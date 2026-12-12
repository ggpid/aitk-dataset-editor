/**
 * Collect files from a drag-and-drop. Plain dropped files are returned as they are;
 * dropped folders are walked recursively and only their image files (plus a .txt
 * caption next to an image with the same stem) are taken.
 *
 * Datasets are flat, so files from folders are uploaded by their base name. When two
 * files would end up with the same name, those files are renamed after their path
 * inside the dropped folder (e.g. "cats/a.png" -> "cats_a.png"); captions follow their image.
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

  // Rename stems that collide (between folders, or with a plainly dropped file).
  const stemOwners = new Map<string, Set<string>>() // lowercase stem -> image keys using it
  const claim = (stem: string, key: string) => {
    const s = stemOwners.get(stem) ?? new Set()
    s.add(key)
    stemOwners.set(stem, s)
  }
  for (const f of plain) claim(stemOf(f.name).toLowerCase(), '\0plain:' + stemOf(f.name).toLowerCase())
  for (const f of picked) if (IMAGE_EXTS.has(extOf(f.path))) claim(stemOf(f.file.name).toLowerCase(), keyOf(f))
  const renamed = picked.map(({ file, path }) => {
    const collides = (stemOwners.get(stemOf(file.name).toLowerCase())?.size ?? 0) > 1
    if (!collides) return file
    const name = path.replace(/[\\/]+/g, '_')
    return new File([file], name, { type: file.type, lastModified: file.lastModified })
  })
  return { files: [...plain, ...renamed], folders: true }
}
