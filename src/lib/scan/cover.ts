// The camera picture fills its box and is cut at the sides ("object-fit: cover").
// Where a tap lies in the picture, and where a code lies on the screen.

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function coverOf(picture: { width: number; height: number }, box: Box) {
  const scale = Math.max(box.width / picture.width, box.height / picture.height);
  const width = picture.width * scale;
  const height = picture.height * scale;
  const left = box.left + (box.width - width) / 2;
  const top = box.top + (box.height - height) / 2;
  return {
    /** The whole picture on the screen, cut parts included. */
    width,
    height,
    /** From the screen into the picture (0..1). */
    into: (x: number, y: number) => ({ x: (x - left) / width, y: (y - top) / height }),
    /** From the picture (0..1) onto the screen. */
    onto: (x: number, y: number) => ({ x: left + x * width, y: top + y * height }),
  };
}
