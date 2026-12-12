/**
 * Collect files from a drag-and-drop. Plain dropped files are returned as they are;
 * dropped folders are walked recursively and only their image files (plus a .txt
 * caption next to an image with the same stem) are taken.
 *
 * Datasets are flat, so files from folders get their folder names as a prefix, from the
 * dropped folder down (e.g. "root/cats/a.png" -> "root_cats_a.png"); captions follow their image.
 */

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.tif', '.tiff'])

const extOf = (name: string) => {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i).toLowerCase() : ''
}
const stemOf = (name: string) => {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(0, i) : name
}

type Found = { file: File; path: string } // path relative to the drop, e.g. "folder/sub/a.png"

function readAll(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  // readEntries returns results in chunks (about 100 in Chrome) until it returns [].
  return new Promise((resolve, reject) => {
    const out: FileSystemEntry[] = []
    const next = () =>
      reader.readEntries((batch) => {
        if (!batch.length) resolve(out)
        else {
          out.push(...batch)
          next()
        }
      }, reject)
    next()
  })
}

const fileOf = (entry: FileSystemFileEntry) => new Promise<File>((res, rej) => entry.file(res, rej))

async function walk(entry: FileSystemEntry, out: Found[]): Promise<void> {
  if (entry.isFile) {
    out.push({ file: await fileOf(entry as FileSystemFileEntry), path: entry.fullPath.replace(/^\//, '') })
  } else if (entry.isDirectory) {
    const children = await readAll((entry as FileSystemDirectoryEntry).createReader())
    for (const c of children) await walk(c, out)
  }
}

/** Files to upload for a drop event; `folders` tells whether any folder was dropped. */
export async function filesFromDrop(dt: DataTransfer): Promise<{ files: File[]; folders: boolean }> {
  // Entries must be taken synchronously, before the first await.
  const entries = Array.from(dt.items ?? [])
    .filter((it) => it.kind === 'file')
    .map((it) => it.webkitGetAsEntry?.() ?? null)
  if (!entries.some((e) => e?.isDirectory)) return { files: Array.from(dt.files), folders: false }

  const plain: File[] = []
  const found: Found[] = []
  for (const e of entries) {
    if (!e) continue
    if (e.isFile) plain.push(await fileOf(e as FileSystemFileEntry))
    else await walk(e, found)
  }

  // Images, and captions that sit next to an image with the same stem.
  const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/') + 1)
  const imageKeys = new Set(
    found.filter((f) => IMAGE_EXTS.has(extOf(f.path))).map((f) => (dirOf(f.path) + stemOf(f.file.name)).toLowerCase()),
  )
  const keyOf = (f: Found) => (dirOf(f.path) + stemOf(f.file.name)).toLowerCase()
  const picked = found.filter((f) => IMAGE_EXTS.has(extOf(f.path)) || (extOf(f.path) === '.txt' && imageKeys.has(keyOf(f))))

  // Prefix each file with its folder path: "root/cats/a.png" -> "root_cats_a.png".
  const renamed = picked.map(({ file, path }) =>
    new File([file], path.replace(/[\\/]+/g, '_'), { type: file.type, lastModified: file.lastModified }),
  )
  return { files: [...plain, ...renamed], folders: true }
}
