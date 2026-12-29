type PasteComposer = {
  getState(): { attachments: readonly { id: string; file?: File }[] };
  addAttachment(file: File): Promise<void>;
};

const COMPARE_CHUNK_BYTES = 1024 * 1024;

async function sameFileContents(left: File, right: File): Promise<boolean> {
  if (left.size !== right.size) return false;
  for (let offset = 0; offset < left.size; offset += COMPARE_CHUNK_BYTES) {
    const [leftBuffer, rightBuffer] = await Promise.all([
      left.slice(offset, offset + COMPARE_CHUNK_BYTES).arrayBuffer(),
      right.slice(offset, offset + COMPARE_CHUNK_BYTES).arrayBuffer(),
    ]);
    const leftBytes = new Uint8Array(leftBuffer);
    const rightBytes = new Uint8Array(rightBuffer);
    if (leftBytes.length !== rightBytes.length) return false;
    for (let index = 0; index < leftBytes.length; index += 1) {
      if (leftBytes[index] !== rightBytes[index]) return false;
    }
  }
  return true;
}

/** Serialize pastes so a second image can see the first while it is being saved. */
export function createPasteAttachmentQueue(composer: PasteComposer, isActive: () => boolean) {
  let tail = Promise.resolve();
  return (files: File[]): Promise<{ duplicates: number; errors: unknown[] }> => {
    const operation = tail.then(async () => {
      let duplicates = 0;
      const errors: unknown[] = [];
      for (const file of files) {
        if (!isActive()) break;
        try {
          let duplicate = false;
          if (file.type.startsWith("image/")) {
            const candidates = composer.getState().attachments.filter((item) => (
              item.file?.type.startsWith("image/") && item.file.size === file.size
            ));
            for (const candidate of candidates) {
              if (!candidate.file || !await sameFileContents(file, candidate.file)) continue;
              if (!isActive()) break;
              // A removed attachment must not prevent the image being pasted again.
              duplicate = composer.getState().attachments.some((item) => item.id === candidate.id && item.file === candidate.file);
              if (duplicate) break;
            }
          }
          if (!isActive()) break;
          if (duplicate) duplicates += 1;
          else await composer.addAttachment(file);
        } catch (error) {
          errors.push(error);
        }
      }
      return { duplicates, errors };
    });
    tail = operation.then(() => undefined, () => undefined);
    return operation;
  };
}
