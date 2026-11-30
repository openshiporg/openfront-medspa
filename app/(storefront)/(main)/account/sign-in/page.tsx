import type { Metadata } from 'next'
import { CustomerAuthForm } from '@/features/storefront/account/CustomerAuthForm'
import { storefrontMetadata } from '@/features/storefront/lib/data/brand'

export async function generateMetadata(): Promise<Metadata> {
  return storefrontMetadata('Sign in')
}

export default async function Page({ searchParams }: { searchParams?: Promise<{ next?: string }> }) {
  const next = (searchParams ? await searchParams : {}).next
  return <CustomerAuthForm mode="sign-in" next={typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : undefined} />
}
