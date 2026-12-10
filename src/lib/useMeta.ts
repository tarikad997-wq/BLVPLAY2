import { useEffect } from "react";

const SUFFIX = " | BLV Play";

/**
 * Sets a unique <title> and meta description for the current page.
 * Pass `{ noindex: true }` for pages that must not be indexed (e.g. 404).
 */
export function useMeta(title: string, description: string, options?: { noindex?: boolean }) {
  const noindex = Boolean(options?.noindex);

  useEffect(() => {
    document.title = title.includes("BLV Play") ? title : title + SUFFIX;
    let tag = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (!tag) {
      tag = document.createElement("meta");
      tag.name = "description";
      document.head.appendChild(tag);
    }
    tag.content = description;
  }, [title, description]);

  useEffect(() => {
    if (!noindex) return;
    const robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    if (!robots) return;
    const previous = robots.content;
    robots.content = "noindex, follow";
    return () => {
      robots.content = previous;
    };
  }, [noindex]);
}
