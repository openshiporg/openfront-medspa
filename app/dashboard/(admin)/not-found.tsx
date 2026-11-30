import { SearchX } from 'lucide-react';
import { PageHeader, PillLink, PlatformPage, Track } from '@/features/platform/components/medspa-ui';

/**
 * Inside the dashboard a missing page, or a page this role cannot open, stays in the dashboard
 * (sidebar and all) instead of falling through to the storefront's 404.
 */
export default function DashboardNotFound() {
  return (
    <PlatformPage breadcrumbs={[{ label: 'Not available' }]} width="narrow">
      <PageHeader title="This page isn't available" icon={SearchX} />
      <section className="grid gap-3 rounded-[6px] border bg-card p-4">
        <p className="text-sm text-muted-foreground">It doesn&apos;t exist, or your role doesn&apos;t include it. If you need it for your work, ask the practice owner to add it to your role.</p>
        <Track><PillLink href="/dashboard" variant="primary">Dashboard home</PillLink><PillLink href="/dashboard/platform/appointments">Appointments</PillLink></Track>
      </section>
    </PlatformPage>
  );
}
