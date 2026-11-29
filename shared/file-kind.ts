// What an attached file looks like in lists and chips: a Lucide icon name (Paseo's plugin
// `Icon`) and whether it can show inline as an image or play as a video.

export interface FileKind {
  icon: string;
  isImage: boolean;
  /** A video the web app can play: only webm and mp4, which browsers play everywhere. */
  isVideo: boolean;
  /** The MIME type to use for a data URI when the upload didn't say. */
  mime: string;
}

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};

const VIDEO_MIME: Record<string, string> = {
  webm: "video/webm",
  mp4: "video/mp4",
};

const GROUPS: { icon: string; ext: string[] }[] = [
  { icon: "FileText", ext: ["txt", "md", "markdown", "log", "rtf", "pdf", "doc", "docx", "odt", "pages"] },
  { icon: "FileSpreadsheet", ext: ["csv", "tsv", "xls", "xlsx", "ods", "numbers"] },
  {
    icon: "FileCode",
    ext: ["js", "jsx", "ts", "tsx", "json", "yaml", "yml", "toml", "xml", "html", "css", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "sh", "sql", "diff", "patch"],
  },
  { icon: "FileArchive", ext: ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"] },
  { icon: "FileAudio", ext: ["mp3", "wav", "m4a", "aac", "flac", "ogg"] },
  { icon: "File", ext: ["mp4", "mov", "webm", "mkv", "avi"] },
];

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function fileKind(name: string, mime?: string | null): FileKind {
  const ext = extensionOf(name);
  const imageMime = IMAGE_MIME[ext] ?? (mime?.startsWith("image/") ? mime : undefined);
  if (imageMime) return { icon: "FileImage", isImage: true, isVideo: false, mime: imageMime };
  const videoMime = VIDEO_MIME[ext];
  if (videoMime) return { icon: "FileVideoCamera", isImage: false, isVideo: true, mime: videoMime };
  const group = GROUPS.find((g) => g.ext.includes(ext));
  return { icon: group?.icon ?? "File", isImage: false, isVideo: false, mime: mime || "application/octet-stream" };
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
