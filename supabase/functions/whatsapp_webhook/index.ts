import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { getSecret } from "../_shared/integrationSecrets.ts";
import { downloadMedia, normalizePhone } from "../_shared/whatsapp.ts";

// Meta WhatsApp webhook. GET answers Meta's verification handshake; POST
// delivers customer replies and delivery statuses, signed with the app secret.
const OPT_OUT = /^(stop|unsubscribe|cancel|إلغاء|ايقاف|إيقاف|وقف)$/i;

async function validSignature(raw: string, header: string | null) {
  const secret = await getSecret("wa_app_secret");
  if (!secret || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)),
  );
  const expected = [...signature]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  // constant-time comparison
  const given = header.slice(7);
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  }
  return diff === 0;
}

const STATUS_MAP: Record<string, string> = {
  sent: "sent",
  delivered: "delivered",
  read: "read",
  failed: "failed",
};

// Statuses a message may still be in when this report arrives
const BEFORE: Record<string, string[]> = {
  sent: ["queued"],
  delivered: ["queued", "sent"],
  read: ["queued", "sent", "delivered"],
  failed: ["queued", "sent"],
};

/** Message the business typed in the WhatsApp Business app (coexistence). */
async function handleEcho(echo: any) {
  const phone = normalizePhone(echo.to);
  if (!phone) return;
  const text =
    echo.type === "text" ? String(echo.text?.body ?? "") : `[${echo.type}]`;
  const { data: companies } = await supabaseAdmin
    .from("companies")
    .select("id,phone_number")
    .not("phone_number", "is", null)
    .limit(5000);
  const company = (companies ?? []).find(
    (c) => normalizePhone(c.phone_number) === phone,
  );
  const { error } = await supabaseAdmin.from("whatsapp_messages").insert({
    company_id: company?.id ?? null,
    phone,
    direction: "out",
    body: text,
    status: "sent",
    wa_message_id: echo.id,
  });
  // 23505: the CRM already stored this message when it sent it
  if (error && error.code !== "23505") {
    console.error("whatsapp_webhook echo insert", error);
  }
}

/** What a message says, in words the Inbox can show. */
function messageText(message: any): string {
  const caption = (media: any) =>
    media?.caption ? `\n${String(media.caption)}` : "";
  switch (message.type) {
    case "text":
      return String(message.text?.body ?? "");
    case "button":
      return String(message.button?.text ?? "");
    case "interactive":
      return String(
        message.interactive?.button_reply?.title ??
          message.interactive?.list_reply?.title ??
          "[interactive]",
      );
    case "contacts": {
      // a shared contact card: name, numbers, emails
      const cards = (message.contacts ?? []).map((c: any) => {
        const name =
          c.name?.formatted_name ||
          [c.name?.first_name, c.name?.last_name].filter(Boolean).join(" ") ||
          "Contact";
        const phones = (c.phones ?? []).map(
          (p: any) => p.phone || (p.wa_id ? `+${p.wa_id}` : ""),
        );
        const emails = (c.emails ?? []).map((e: any) => e.email);
        const org = c.org?.company ? [c.org.company] : [];
        return [`👤 ${name}`, ...org, ...phones, ...emails]
          .filter(Boolean)
          .join("\n");
      });
      return cards.length ? cards.join("\n\n") : "[contact]";
    }
    case "location": {
      const { latitude, longitude, name, address } = message.location ?? {};
      return [
        "📍 Location",
        name,
        address,
        latitude != null && longitude != null
          ? `https://maps.google.com/?q=${latitude},${longitude}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "reaction":
      return `Reacted ${message.reaction?.emoji ?? ""}`.trim();
    case "image":
    case "video":
    case "document":
    case "audio":
    case "sticker":
      return `[${message.type}]${caption(message[message.type])}`;
    default:
      return `[${message.type}]`;
  }
}

const MEDIA_TYPES = ["audio", "image", "video", "document", "sticker"];

const EXTENSIONS: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "application/pdf": "pdf",
};

async function saveMedia(messageId: number, media: any) {
  const file = await downloadMedia(String(media.id));
  if ("error" in file) {
    await supabaseAdmin
      .from("whatsapp_messages")
      .update({ error: `Could not get the file: ${file.error}`.slice(0, 300) })
      .eq("id", messageId);
    return;
  }
  // "audio/ogg; codecs=opus" -> "audio/ogg"
  const mime = file.mime.split(";")[0].trim().toLowerCase();
  const name = media.filename ? String(media.filename) : null;
  const extension =
    EXTENSIONS[mime] ?? name?.split(".").pop()?.replace(/\W/g, "") ?? "bin";
  const path = `${messageId}/file.${extension}`;
  const { error } = await supabaseAdmin.storage
    .from("wa-media")
    .upload(path, file.bytes, {
      contentType: mime || "application/octet-stream",
      upsert: true,
    });
  if (error) throw error;
  await supabaseAdmin
    .from("whatsapp_messages")
    .update({ media_path: path, media_mime: mime, media_name: name })
    .eq("id", messageId);
}

async function handleMessage(message: any) {
  const phone = normalizePhone(message.from);
  if (!phone) return;
  const text = messageText(message);

  // The customer is matched to a company by phone number
  const { data: companies } = await supabaseAdmin
    .from("companies")
    .select("id,name,sales_id,phone_number")
    .not("phone_number", "is", null)
    .limit(5000);
  const company = (companies ?? []).find(
    (c) => normalizePhone(c.phone_number) === phone,
  );

  const { data: saved, error } = await supabaseAdmin
    .from("whatsapp_messages")
    .insert({
      company_id: company?.id ?? null,
      phone,
      direction: "in",
      body: text,
      status: "received",
      wa_message_id: message.id,
    })
    .select("id")
    .single();
  if (error) {
    // 23505: Meta delivered this message twice; nothing more to do
    if (error.code !== "23505") console.error("whatsapp_webhook insert", error);
    return;
  }
  // copied in the background so Meta gets its answer straight away
  if (MEDIA_TYPES.includes(message.type) && message[message.type]?.id) {
    EdgeRuntime.waitUntil(
      saveMedia(saved.id, message[message.type]).catch((e) =>
        console.error("whatsapp_webhook media", e),
      ),
    );
  }
  if (!company) return;

  if (OPT_OUT.test(text.trim())) {
    await supabaseAdmin
      .from("companies")
      .update({ whatsapp_opted_out: true })
      .eq("id", company.id);
    return;
  }

  // A reply needs a human: task for the account manager, due now
  await supabaseAdmin.from("tasks").insert({
    company_id: company.id,
    sales_id: company.sales_id,
    type: "none",
    text: `Reply on WhatsApp to ${company.name}: ${text.slice(0, 120)}`,
    due_date: new Date().toISOString(),
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "GET") {
    const url = new URL(req.url);
    const expected = await getSecret("wa_verify_token");
    if (
      expected &&
      url.searchParams.get("hub.mode") === "subscribe" &&
      url.searchParams.get("hub.verify_token") === expected
    ) {
      return new Response(url.searchParams.get("hub.challenge") ?? "", {
        status: 200,
      });
    }
    return new Response("Forbidden", { status: 403 });
  }

  if (req.method !== "POST") return new Response("", { status: 405 });
  const raw = await req.text();
  if (!(await validSignature(raw, req.headers.get("x-hub-signature-256")))) {
    return new Response("Invalid signature", { status: 401 });
  }

  try {
    const payload = JSON.parse(raw);
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value ?? {};
        for (const message of value.messages ?? [])
          await handleMessage(message);
        for (const echo of value.message_echoes ?? []) await handleEcho(echo);
        for (const status of value.statuses ?? []) {
          const mapped = STATUS_MAP[status.status];
          if (!mapped || !status.id) continue;
          const error = status.errors?.[0];
          // Meta can deliver reports out of order (a late "sent" after
          // "delivered"): a status may only move forward, never back
          await supabaseAdmin
            .from("whatsapp_messages")
            .update({
              status: mapped,
              error: error ? `${error.code}: ${error.title}` : null,
            })
            .eq("wa_message_id", status.id)
            .in("status", BEFORE[mapped]);
        }
      }
    }
  } catch (e) {
    console.error("whatsapp_webhook", e);
  }
  // Always 200 once the signature is valid, so Meta does not keep retrying
  return new Response("OK", { status: 200 });
});
