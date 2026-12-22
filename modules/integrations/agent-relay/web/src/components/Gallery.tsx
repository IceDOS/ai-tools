import { useEffect } from "react";
import { Button, CloseButton, Link, Modal, Separator, Typography } from "@heroui/react";
import { ChevronLeft, ChevronRight } from "@gravity-ui/icons";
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
      <Modal.Backdrop variant="blur">
        <Modal.Container placement="center" className="p-0 tab:p-4">
          <Modal.Dialog className="h-dvh w-screen max-w-none rounded-none p-0 tab:h-[86dvh] tab:w-[92vw] tab:max-w-[84rem] tab:rounded-2xl">
            {image && (
              <>
                <Modal.Header className="flex-row items-center gap-2 px-4 pt-[max(1rem,env(safe-area-inset-top))] tab:pt-4">
                  <Modal.Heading className="min-w-0 flex-1 truncate">{image.name}</Modal.Heading>
                  {many && (
                    <Typography type="body-xs" color="muted" className="leading-4">
                      {at + 1} / {images.length}
                    </Typography>
                  )}
                  <CloseButton aria-label="Close the image" onPress={onClose} />
                </Modal.Header>
                <Modal.Body className="relative flex min-h-0 flex-1 items-center justify-center p-0 tab:p-2">
                  <img
                    src={image.url}
                    alt={image.name}
                    className="max-h-full max-w-full rounded-none object-contain tab:rounded-2xl"
                  />
                  {many && (
                    <>
                      <Button
                        variant="secondary"
                        size="lg"
                        isIconOnly
                        aria-label="Previous image"
                        className={`left-2 tab:left-4 ${arrow}`}
                        onPress={() => step(-1)}
                      >
                        <ChevronLeft aria-hidden className="size-5" />
                      </Button>
                      <Button
                        variant="secondary"
                        size="lg"
                        isIconOnly
                        aria-label="Next image"
                        className={`right-2 tab:right-4 ${arrow}`}
                        onPress={() => step(1)}
                      >
                        <ChevronRight aria-hidden className="size-5" />
                      </Button>
                    </>
                  )}
                </Modal.Body>
                <Separator />
                <Modal.Footer className="items-center justify-between px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
                  <Typography className="min-w-0 truncate leading-4" type="body-xs" color="muted">
                    {labelOf(image.from)} · {clock(image.ts)}
                  </Typography>
                  <Link href={image.url} target="_blank" rel="noreferrer" className="shrink-0 text-xs">
                    Open original
                  </Link>
                </Modal.Footer>
              </>
            )}
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
