declare module '*/node_modules/yazl/index.js' {
  import type { Readable } from 'node:stream'

  type EntryOptions = { mode: number; mtime: Date }
  class ZipFile {
    readonly outputStream: Readable
    addEmptyDirectory(path: string, options: EntryOptions): void
    addBuffer(buffer: Buffer, path: string, options: EntryOptions): void
    addFile(source: string, path: string, options: EntryOptions & { compress?: boolean }): void
    end(): void
  }
  const yazl: { ZipFile: typeof ZipFile }
  export default yazl
}

declare module '*/node_modules/yauzl/index.js' {
  import type { Readable } from 'node:stream'

  export type ZipEntry = { fileName: string; uncompressedSize: number; compressionMethod: number;
    externalFileAttributes: number; crc32: number }
  type ZipReader = { eachEntry(): AsyncIterable<ZipEntry>; openReadStreamPromise(entry: ZipEntry): Promise<Readable>; close(): void }
  const yauzl: { openPromise(path: string, options: { lazyEntries: boolean; strictFileNames: boolean }): Promise<ZipReader> }
  export default yauzl
}
