-- Voice notes, photos, videos and documents customers send on WhatsApp are
-- copied into a private bucket so they can be played and downloaded in the CRM
alter table public.whatsapp_messages
    add column media_path text,
    add column media_mime text,
    add column media_name text;

insert into storage.buckets (id, name, public, file_size_limit)
values ('wa-media', 'wa-media', false, 52428800)
on conflict (id) do nothing;

create policy "WhatsApp media select" on storage.objects for select to authenticated using (bucket_id = 'wa-media');
