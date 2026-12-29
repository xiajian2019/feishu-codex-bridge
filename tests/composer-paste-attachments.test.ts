import { describe, expect, it } from "bun:test";
import { createPasteAttachmentQueue } from "../web/src/composer-paste-attachments.js";

type Item = { id: string; file: File };

function setup(initial: Item[] = []) {
  const attachments = [...initial];
  let active = true;
  const enqueue = createPasteAttachmentQueue({
    getState: () => ({ attachments }),
    async addAttachment(file) {
      // Model the asynchronous IndexedDB save before the attachment is visible.
      await new Promise((resolve) => setTimeout(resolve, 1));
      attachments.push({ id: String(Math.random()), file });
    },
  }, () => active);
  return { attachments, enqueue, stop: () => { active = false; } };
}

function image(bytes: BlobPart, name = "image.png"): File {
  return new File([bytes], name, { type: "image/png" });
}

describe("tmux composer pasted attachments", () => {
  it("serializes rapid pastes and compares image contents instead of names", async () => {
    const fixture = setup();
    const first = fixture.enqueue([image("same", "first.png")]);
    const second = fixture.enqueue([image("same", "other.png")]);
    const different = fixture.enqueue([image("diff", "first.png")]);

    expect(await first).toEqual({ duplicates: 0, errors: [] });
    expect(await second).toEqual({ duplicates: 1, errors: [] });
    expect(await different).toEqual({ duplicates: 0, errors: [] });
    expect(fixture.attachments.map(({ file }) => file.name)).toEqual(["first.png", "first.png"]);
  });

  it("checks restored and selected files but accepts an image again after removal", async () => {
    const restored = image("restored", "selected.png");
    const fixture = setup([{ id: "restored", file: restored }]);
    expect((await fixture.enqueue([image("restored", "clipboard.png")])).duplicates).toBe(1);
    expect(fixture.attachments).toHaveLength(1);
    fixture.attachments.splice(0, 1);
    expect((await fixture.enqueue([image("restored", "clipboard.png")])).duplicates).toBe(0);
    expect(fixture.attachments).toHaveLength(1);
  });

  it("compares large images in bounded chunks, including the last chunk", async () => {
    const bytes = new Uint8Array(1024 * 1024 + 3);
    bytes[bytes.length - 1] = 1;
    const existing = image(bytes, "saved.png");
    const same = image(bytes, "same.png");
    const changed = bytes.slice();
    changed[changed.length - 1] = 2;
    const fixture = setup([{ id: "existing", file: existing }]);
    // Calling arrayBuffer on the whole file would defeat bounded comparison.
    Object.defineProperty(same, "arrayBuffer", { value: () => { throw new Error("whole file read"); } });
    expect((await fixture.enqueue([same])).duplicates).toBe(1);
    expect((await fixture.enqueue([image(changed, "changed.png")])).duplicates).toBe(0);
    expect(fixture.attachments).toHaveLength(2);
  });

  it("preserves non-image files and continues after a failed comparison", async () => {
    const fixture = setup([{ id: "existing", file: image("same") }]);
    const broken = image("same", "broken.png");
    Object.defineProperty(broken, "slice", { value: () => ({ arrayBuffer: async () => { throw new Error("cannot read image"); } }) });
    const text = new File(["same"], "note.txt", { type: "text/plain" });
    const result = await fixture.enqueue([broken, text, text, image("diff")]);
    expect(result.duplicates).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect((result.errors[0] as Error).message).toBe("cannot read image");
    expect(fixture.attachments.map(({ file }) => file.name)).toEqual(["image.png", "note.txt", "note.txt", "image.png"]);
  });

  it("does not retain a duplicate match when its attachment is removed during comparison", async () => {
    const existing = image("same");
    const fixture = setup([{ id: "existing", file: existing }]);
    let resolveRead!: () => void;
    let startedRead!: () => void;
    const reading = new Promise<void>((resolve) => { startedRead = resolve; });
    const resume = new Promise<void>((resolve) => { resolveRead = resolve; });
    const pasted = image("same", "clipboard.png");
    const originalSlice = pasted.slice.bind(pasted);
    Object.defineProperty(pasted, "slice", { value: (start: number, end: number) => {
      const chunk = originalSlice(start, end);
      return { arrayBuffer: async () => { startedRead(); await resume; return chunk.arrayBuffer(); } };
    } });
    const pending = fixture.enqueue([pasted]);
    await reading;
    fixture.attachments.splice(0, 1);
    resolveRead();
    expect((await pending).duplicates).toBe(0);
    expect(fixture.attachments.map(({ file }) => file.name)).toEqual(["clipboard.png"]);
  });

  it("stops queued pastes when the composer is closed", async () => {
    const fixture = setup();
    fixture.stop();
    expect(await fixture.enqueue([image("image")])).toEqual({ duplicates: 0, errors: [] });
    expect(fixture.attachments).toHaveLength(0);
  });
});
