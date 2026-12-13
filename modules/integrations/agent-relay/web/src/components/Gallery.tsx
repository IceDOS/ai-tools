import { useEffect } from "react";
import { Button, CloseButton, Link, Modal, Separator, Text } from "@heroui/react";
import type { Item } from "../api";
import { clock, splitAttachments } from "../lib";

export type GalleryImage = { url: string; name: string; from: string; ts?: string };

// Every image the view holds, in reading order: the viewer flicks through the thread, not one bubble.
export function imagesOf(items: Item[]): GalleryImage[] {
  const out: GalleryImage[] = [];
  for (const item of items) {
    if (item.type !== "message") continue;
    for (const part of splitAttachments(item.text)) {
      if ("text" in part || !part.image) continue;
      out.push({ url: part.url, name: part.name, from: item.from.id, ts: item.ts });
    }
  }
  return out;
}

// A stroke chevron rather than the "←" glyph: in a 40px circle a text arrow reads as a dash.
function Chevron({ back }: { back?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="size-5"
    >
      <path d={back ? "M14.5 5.5 8 12l6.5 6.5" : "M9.5 5.5 16 12l-6.5 6.5"} />
    </svg>
  );
}

// A lightbox built from the dialog we already use: click an image, then step through the thread.
export default function Gallery({
  images,
  index,
  labelOf,
  onIndex,
  onClose,
}: {
  images: GalleryImage[];
  index: number | null;
  labelOf: (id: string) => string;
  onIndex: (index: number) => void;
  onClose: () => void;
}) {
  const at = index ?? 0;
  const image = images[at];
  const many = images.length > 1;
  // Floats over the picture, so it carries its own lift and a hairline edge against either theme.
  const arrow = "absolute top-1/2 -translate-y-1/2 text-foreground shadow-lg ring-1 ring-black/10 dark:ring-white/25";
  const step = (delta: number) => {
    if (!many) return;
    onIndex((at + delta + images.length) % images.length);
  };
  // The dialog swallows Tab, so the arrows are the one key pair the viewer has to hear itself.
  useEffect(() => {
    if (index === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") step(1);
      else if (e.key === "ArrowLeft") step(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, many, at]);
  return (
    <Modal isOpen={index !== null && !!image} onOpenChange={(open) => !open && onClose()}>
      <Modal.Container placement="center" variant="blur">
        <Modal.Dialog className="h-[86vh] w-[92vw] max-w-[84rem]">
          {image && (
            <>
              <Modal.Header className="flex-row items-center gap-2 px-4 pt-4">
                <Modal.Heading className="min-w-0 flex-1 truncate">{image.name}</Modal.Heading>
                {many && (
                  <Text size="xs" variant="muted">
                    {at + 1} / {images.length}
                  </Text>
                )}
                <CloseButton aria-label="Close the image" onPress={onClose} />
              </Modal.Header>
              <Modal.Body className="relative flex min-h-0 flex-1 items-center justify-center p-2">
                <img
                  src={image.url}
                  alt={image.name}
                  className="max-h-full max-w-full rounded-2xl object-contain"
                />
                {many && (
                  <>
                    <Button
                      variant="secondary"
                      size="lg"
                      isIconOnly
                      aria-label="Previous image"
                      className={`left-4 ${arrow}`}
                      onPress={() => step(-1)}
                    >
                      <Chevron back />
                    </Button>
                    <Button
                      variant="secondary"
                      size="lg"
                      isIconOnly
                      aria-label="Next image"
                      className={`right-4 ${arrow}`}
                      onPress={() => step(1)}
                    >
                      <Chevron />
                    </Button>
                  </>
                )}
              </Modal.Body>
              <Separator />
              <Modal.Footer className="items-center justify-between px-4 py-3">
                <Text size="xs" variant="muted" className="min-w-0 truncate">
                  {labelOf(image.from)} · {clock(image.ts)}
                </Text>
                <Link href={image.url} target="_blank" rel="noreferrer" className="shrink-0 text-xs">
                  Open original
                </Link>
              </Modal.Footer>
            </>
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal>
  );
}
