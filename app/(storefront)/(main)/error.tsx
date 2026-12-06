"use client"

import Link from "next/link"

/** Shown inside the storefront header and footer when a page fails to load, instead of a bare unbranded screen. */
export default function StorefrontError() {
  return (
    <div className="sf-container sf-page-pad flex min-h-[60vh] flex-col items-center justify-center gap-5 text-center">
      <span className="sf-lens sf-dew block w-24" aria-hidden="true" />
      <h1 className="sf-display text-[length:var(--sf-text-display-s)]">This page didn&apos;t load</h1>
      <p className="max-w-[44ch] text-[length:var(--sf-text-sm)] text-[var(--sf-ink-2)]">Reload to try again. If you were paying, reload before you pay again: your payment may already have gone through.</p>
      <div className="sf-track">
        <button type="button" className="sf-pill sf-pill-primary" onClick={() => window.location.reload()}>Reload</button>
        <Link href="/" className="sf-pill">Home</Link>
      </div>
    </div>
  )
}
