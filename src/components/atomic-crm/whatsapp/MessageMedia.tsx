import { Download } from "lucide-react";
import { useEffect, useState } from "react";

import { getSupabaseClient } from "../providers/supabase/supabase";

export type MediaInfo = {
  body: string;
  media_path?: string | null;
  media_mime?: string | null;
  media_name?: string | null;
};

// signed links last an hour; reuse them so players don't restart on refresh
const cache = new Map<string, { url: string; expires: number }>();

const useSignedUrl = (path?: string | null) => {
  const [url, setUrl] = useState(() =>
    path ? cache.get(path)?.url : undefined,
  );
  useEffect(() => {
    if (!path) return;
    const hit = cache.get(path);
    if (hit && hit.expires > Date.now()) {
      setUrl(hit.url);
      return;
    }
    getSupabaseClient()
      .storage.from("wa-media")
      .createSignedUrl(path, 3600)
      .then(({ data }) => {
        if (!data?.signedUrl) return;
        cache.set(path, {
          url: data.signedUrl,
          expires: Date.now() + 50 * 60_000,
        });
        setUrl(data.signedUrl);
      });
  }, [path]);
  return url;
};

/** The text of a WhatsApp message, with its voice note, photo or file. */
export const MessageBody = ({ message }: { message: MediaInfo }) => {
  const url = useSignedUrl(message.media_path);
  const mime = message.media_mime ?? "";
  // "[audio]" is only a placeholder once the file itself can be shown
  const text = message.media_path
    ? message.body.replace(/^\[(audio|image|video|document|sticker)\]\n?/, "")
    : message.body;

  const download = async () => {
    const extension = message.media_path!.split(".").pop();
    const { data } = await getSupabaseClient()
      .storage.from("wa-media")
      .createSignedUrl(message.media_path!, 60, {
        download: message.media_name ?? `whatsapp-file.${extension}`,
      });
    if (data?.signedUrl) window.location.assign(data.signedUrl);
  };

  return (
    <>
      {message.media_path &&
        (!url ? (
          <p className="text-xs opacity-70">Loading file…</p>
        ) : mime.startsWith("audio/") ? (
          <audio controls preload="metadata" src={url} className="w-64" />
        ) : mime.startsWith("image/") ? (
          <a href={url} target="_blank" rel="noreferrer">
            <img
              src={url}
              alt="Received on WhatsApp"
              className="max-h-64 rounded-md"
            />
          </a>
        ) : mime.startsWith("video/") ? (
          <video controls src={url} className="max-h-64 rounded-md" />
        ) : (
          <p className="font-medium">📄 {message.media_name ?? "Document"}</p>
        ))}
      {message.media_path && (
        <button
          type="button"
          onClick={download}
          className="mt-1 flex items-center gap-1 text-xs underline"
        >
          <Download className="h-3 w-3" />
          Download
        </button>
      )}
      {text && (
        <p dir="auto" className="whitespace-pre-wrap">
          {text}
        </p>
      )}
    </>
  );
};
