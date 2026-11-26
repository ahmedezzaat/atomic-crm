-- A company can have several phone numbers: the main one plus any others
alter table public.companies add column extra_phones text[] not null default '{}';

create or replace view public.companies_summary with (security_invoker = on) as
select
    c.id,
    c.created_at,
    c.name,
    c.sector,
    c.size,
    c.linkedin_url,
    c.website,
    c.phone_number,
    c.address,
    c.zipcode,
    c.city,
    c.state_abbr,
    c.sales_id,
    c.context_links,
    c.country,
    c.description,
    c.revenue,
    c.tax_identifier,
    c.logo,
    count(distinct d.id) as nb_deals,
    count(distinct co.id) as nb_contacts,
    c.competitor,
    c.lead_source,
    c.tags,
    c.whatsapp_opt_in,
    c.whatsapp_opted_out,
    c.email,
    c.extra_phones
from public.companies c
    left join public.deals d on c.id = d.company_id
    left join public.contacts co on c.id = co.company_id
group by c.id;

-- The same rules the server uses: digits only, 00 prefix dropped, Egyptian 01… gets 20
create or replace function public.normalize_wa_phone(raw text) returns text
    language sql immutable set search_path = ''
as $$
    select case when length(d2) between 10 and 15 then d2 end
    from (
        select case when d1 ~ '^01[0-9]{9}$' then '2' || d1 else d1 end as d2
        from (
            select case when d0 like '00%' then substr(d0, 3) else d0 end as d1
            from (select regexp_replace(coalesce(raw, ''), '[^0-9]', '', 'g') as d0) a
        ) b
    ) c
$$;

-- Which company a WhatsApp number belongs to; a main number wins over an extra one
create or replace function public.company_id_by_phone(p text) returns bigint
    language sql stable security definer set search_path = ''
as $$
    select c.id
    from public.companies c
    where public.normalize_wa_phone(c.phone_number) = p
       or exists (select 1 from unnest(c.extra_phones) x where public.normalize_wa_phone(x) = p)
    order by (public.normalize_wa_phone(c.phone_number) is not distinct from p) desc, c.id
    limit 1
$$;
revoke all on function public.company_id_by_phone(text) from public, anon, authenticated;
grant execute on function public.company_id_by_phone(text) to service_role;
