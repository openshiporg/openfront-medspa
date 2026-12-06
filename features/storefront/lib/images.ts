export interface StorefrontImageLike {
  image?: {
    url?: string | null
  } | null
  imagePath?: string | null
  metadata?: unknown
  altText?: string | null
}

function imagePathFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null
  const value = (metadata as { imagePath?: unknown }).imagePath
  return typeof value === "string" ? value : null
}

export function normalizePublicImagePath(path?: string | null): string | null {
  if (!path) return null
  const trimmed = path.trim()
  if (!trimmed) return null

  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("/images/")
  ) {
    return trimmed
  }

  return trimmed.startsWith("/") ? `/images${trimmed}` : `/images/${trimmed}`
}

export function getStorefrontImageSrc(image?: StorefrontImageLike | null): string | null {
  return (
    image?.image?.url ||
    normalizePublicImagePath(image?.imagePath) ||
    normalizePublicImagePath(imagePathFromMetadata(image?.metadata))
  )
}

const PHOTO_WIDTHS = [160, 360, 640, 960, 1440, 2000]

/**
 * Turns an uploaded photo's link into the resized, long-cached copy served by /images/p.
 * `width` is the widest the photo is shown in CSS pixels; the browser picks from srcSet for sharp screens.
 * Anything that is not an uploaded photo (a bundled /images file, a data: link) is returned unchanged.
 */
export function storefrontPhoto(src: string | null | undefined, width: number): { src?: string; srcSet?: string } {
  if (!src) return {}
  const file = /^https?:\/\/[^?#]*\/([A-Za-z0-9_-]{10,64}\.(?:jpg|png|webp|gif))(?:[?#]|$)/.exec(src)?.[1]
  if (!file) return { src }
  const base = PHOTO_WIDTHS.find(w => w >= width) ?? 2000
  return {
    src: `/images/p/${file}?w=${base}`,
    srcSet: [1, 2].map(scale => `/images/p/${file}?w=${PHOTO_WIDTHS.find(w => w >= width * scale) ?? 2000} ${scale}x`).join(", "),
  }
}
