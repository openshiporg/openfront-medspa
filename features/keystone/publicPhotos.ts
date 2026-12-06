import { keystoneContext } from './context'

/** Widths the storefront asks for. Anything else snaps to the next one up, so the cache stays small. */
export const PHOTO_WIDTHS = [160, 360, 640, 960, 1440, 2000] as const

const YEAR = 'public, max-age=31536000, immutable'
const known = new Map<string, boolean>()
const resized = new Map<string, Uint8Array>()
const RESIZED_LIMIT = 200

/** Storefront photos only: catalog, provider and published-room pictures of an active practice. */
async function isPublicPhoto(id: string, extension: string): Promise<boolean> {
  const key = `${id}.${extension}`
  const cached = known.get(key)
  if (cached !== undefined) return cached
  const prisma = keystoneContext.prisma as any
  const [image, room] = await Promise.all([
    prisma.medSpaImage.findFirst({ where: { image_id: id, image_extension: extension, practice: { isActive: true } }, select: { id: true } }),
    prisma.resource.findFirst({ where: { image_id: id, image_extension: extension, isActive: true, isPublic: true }, select: { id: true } }),
  ])
  const ok = Boolean(image || room)
  if (ok) known.set(key, true)
  return ok
}

/**
 * Serves a storefront photo resized to the asked width as WebP, cacheable for a year.
 * Uploads are multi-megabyte originals behind five-minute signed links; a photo's id never
 * changes content, so the resized copy can be cached by browsers for good.
 */
export async function servePublicPhoto(file: string, widthParam: string | null): Promise<Response> {
  const match = /^([A-Za-z0-9_-]{10,64})\.(jpg|png|webp|gif)$/.exec(file)
  if (!match) return new Response(null, { status: 404 })
  const [, id, extension] = match
  const asked = Number(widthParam) || 960
  const width = PHOTO_WIDTHS.find(w => w >= asked) ?? PHOTO_WIDTHS[PHOTO_WIDTHS.length - 1]
  const key = `${id}.${extension}@${width}`
  const headers = { 'Content-Type': 'image/webp', 'Cache-Control': YEAR, 'X-Content-Type-Options': 'nosniff' }
  const hit = resized.get(key)
  if (hit) return new Response(hit as BodyInit, { headers })
  if (!(await isPublicPhoto(id, extension))) return new Response(null, { status: 404 })
  const original = await keystoneContext.images('my_images').getUrl(id, extension as any)
  const source = /^https?:/.test(original) ? original : null
  if (!source) return new Response(null, { status: 404 })
  try {
    const upstream = await fetch(source, { signal: AbortSignal.timeout(20_000) })
    if (!upstream.ok) return new Response(null, { status: 404 })
    const sharp = (await import('sharp')).default
    const bytes = new Uint8Array(await sharp(Buffer.from(await upstream.arrayBuffer())).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 74 }).toBuffer())
    if (resized.size >= RESIZED_LIMIT) resized.delete(resized.keys().next().value as string)
    resized.set(key, bytes)
    return new Response(bytes as BodyInit, { headers })
  } catch {
    // Resizing is an improvement, never a reason for a missing photo: fall back to the original.
    return Response.redirect(source, 302)
  }
}
