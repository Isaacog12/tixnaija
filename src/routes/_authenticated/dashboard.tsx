import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  CalendarDays,
  Copy,
  MapPin,
  Plus,
  QrCode,
  Ticket,
  Zap,
  Users,
  BarChart2,
  Clock,
  XCircle,
  ArrowRight,
  FileEdit,
  Shield,
  Layout,
  Sun,
  Moon,
  Settings,
  Mail,
  Phone,
  Search,
  CheckCircle,
  AlertCircle,
  Bell,
} from "lucide-react";
import { toast } from "@/lib/toast";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { formatNaira, formatDate, formatDateShort } from "@/lib/currency";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PromoCodesTab } from "@/components/promo-codes-tab";
import { PromotersTab } from "@/components/promoters-tab";
import { PayoutsTab } from "@/components/payouts-tab";

export const Route = createFileRoute("/_authenticated/dashboard")({
  component: Dashboard,
});

async function fetchAllRows<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await fetchPage(from, from + 999);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) return rows;
  }
}

async function fetchMyEvents() {
  const { data: userData } = await supabase.auth.getUser();
  const userId = userData.user?.id;
  if (!userId) throw new Error("Not signed in");

  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("is_organizer, is_admin, full_name, paystack_subaccount_code")
    .eq("id", userId)
    .maybeSingle();
  if (profileError) throw profileError;

  const { data: roleRows, error: rolesError } = await supabase
    .from("user_roles")
    .select("role")
    .eq("user_id", userId);
  if (rolesError) throw rolesError;
  const userRoles = (roleRows ?? []).map((r: any) => r.role);
  const isAdmin = userRoles.includes("admin");
  const isCustomerCare = userRoles.includes("customer_care");

  const { data: latestApp, error: applicationError } = await supabase
    .from("organizer_applications")
    .select("status, admin_note, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (applicationError) throw applicationError;

  const events = await fetchAllRows((from, to) =>
    supabase
      .from("events")
      .select("id, title, slug, city, start_datetime, status, cover_image_url, event_series(title)")
      .is("deleted_at", null)
      .eq("organizer_id", userId)
      .order("start_datetime", { ascending: true })
      .order("id")
      .range(from, to),
  );

  const eventIds = events.map((e: any) => e.id);
  let statsByEvent: Record<string, { sold: number; revenueKobo: number }> = {};
  if (eventIds.length) {
    const types = await fetchAllRows((from, to) =>
      supabase
        .from("ticket_types")
        .select("event_id, quantity_sold")
        .in("event_id", eventIds)
        .order("id")
        .range(from, to),
    );

    const orders = await fetchAllRows((from, to) =>
      supabase
        .from("orders")
        .select("event_id, total_kobo")
        .in("event_id", eventIds)
        .eq("status", "paid")
        .order("id")
        .range(from, to),
    );

    for (const t of types ?? []) {
      const s = statsByEvent[t.event_id] ?? { sold: 0, revenueKobo: 0 };
      s.sold += t.quantity_sold;
      statsByEvent[t.event_id] = s;
    }

    for (const o of orders ?? []) {
      const s = statsByEvent[o.event_id] ?? { sold: 0, revenueKobo: 0 };
      s.revenueKobo += o.total_kobo || 0;
      statsByEvent[o.event_id] = s;
    }
  }

  return {
    profile,
    isAdmin,
    isCustomerCare,
    latestApp: latestApp as { status: "pending" | "approved" | "rejected"; admin_note: string | null; created_at: string } | null,
    events,
    statsByEvent,
  };
}

function Dashboard() {
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["my-events"],
    queryFn: fetchMyEvents,
  });

  const isOrganizer = data?.profile?.is_organizer ?? false;
  const isAdmin = data?.isAdmin ?? false;
  const isCustomerCare = data?.isCustomerCare ?? false;
  const latestApp = data?.latestApp ?? null;
  const events = data?.events ?? [];
  const statsByEvent = data?.statsByEvent ?? {};
  const totalSold = Object.values(statsByEvent).reduce((sum, stats) => sum + stats.sold, 0);
  const totalRevenue = Object.values(statsByEvent).reduce((sum, stats) => sum + stats.revenueKobo, 0);
  const liveEvents = events.filter((event) => event.status === "published").length;
  const upcomingEvents = events.filter(
    (event) => new Date(event.start_datetime).getTime() >= Date.now() && event.status !== "cancelled",
  );

  return (
    <main className="min-h-screen bg-muted/30">
      <div className="mx-auto w-full max-w-[1440px] px-4 py-7 sm:px-6 lg:px-8 lg:py-10">
        <header className="mb-8 flex flex-col gap-5 border-b border-border/70 pb-7 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
              <span className="h-2 w-2 rounded-full bg-primary" />
              TixNaija workspace
            </div>
            <h1 className="font-display text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
              Welcome back{data?.profile?.full_name ? `, ${data.profile.full_name.split(" ")[0]}` : ""}
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground sm:text-base">
              {isOrganizer
                ? "Your events, ticket sales and event operations — all in one place."
                : "Your space for discovering events, managing tickets and getting started with TixNaija."}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && (
              <Button asChild variant="outline" className="h-10 rounded-xl">
                <Link to="/admin"><Shield className="mr-2 h-4 w-4" /> Admin workspace</Link>
              </Button>
            )}
            {isCustomerCare && (
              <Button asChild variant="outline" className="h-10 rounded-xl">
                <Link to="/support">Support portal</Link>
              </Button>
            )}
            <Button asChild variant="outline" className="h-10 rounded-xl">
              <Link to="/browse">Explore events</Link>
            </Button>
            {isOrganizer && (
              <Button asChild className="h-10 rounded-xl shadow-sm">
                <Link to="/events/new"><Plus className="mr-2 h-4 w-4" /> Create event</Link>
              </Button>
            )}
          </div>
        </header>

        {isLoading && (
          <div className="space-y-5" aria-label="Loading dashboard" aria-busy="true">
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {Array.from({ length: 4 }).map((_, index) => (
                <div key={index} className="h-32 animate-pulse rounded-2xl border border-border bg-card" />
              ))}
            </div>
            <div className="h-72 animate-pulse rounded-2xl border border-border bg-card" />
          </div>
        )}

        {!isLoading && error && (
          <section className="rounded-2xl border border-destructive/20 bg-card p-6 sm:p-8" role="alert">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="rounded-xl bg-destructive/10 p-2.5 text-destructive"><AlertCircle className="h-5 w-5" /></div>
                <div>
                  <h2 className="font-semibold text-foreground">We couldn't load your dashboard</h2>
                  <p className="mt-1 max-w-xl text-sm text-muted-foreground">
                    Your account and tickets are safe. Check your connection and try loading your workspace again.
                  </p>
                </div>
              </div>
              <Button onClick={() => refetch()} className="rounded-xl">Try again</Button>
            </div>
          </section>
        )}

        {!isLoading && !error && data && (
          <div className="space-y-7">
            {isOrganizer ? (
              <>
                <section aria-label="Organizer overview" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                  {[
                    { label: "Total events", value: events.length.toLocaleString(), hint: "Events in your workspace", icon: CalendarDays },
                    { label: "Live events", value: liveEvents.toLocaleString(), hint: "Currently published", icon: Zap },
                    { label: "Tickets sold", value: totalSold.toLocaleString(), hint: "Across all your events", icon: Ticket },
                    { label: "Gross sales", value: formatNaira(totalRevenue), hint: "From paid orders", icon: BarChart2 },
                  ].map((metric) => (
                    <article key={metric.label} className="rounded-2xl border border-border/80 bg-card p-5 shadow-sm transition-shadow hover:shadow-md">
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-sm font-medium text-muted-foreground">{metric.label}</p>
                        <span className="rounded-xl bg-primary/8 p-2.5 text-primary"><metric.icon className="h-4 w-4" aria-hidden /></span>
                      </div>
                      <p className="mt-4 break-words font-display text-2xl font-semibold tracking-tight text-foreground tabular-nums sm:text-3xl">{metric.value}</p>
                      <p className="mt-1 text-xs text-muted-foreground">{metric.hint}</p>
                    </article>
                  ))}
                </section>

                <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
                  <section className="min-w-0 overflow-hidden rounded-2xl border border-border/80 bg-card shadow-sm">
                    <div className="flex flex-col gap-3 border-b border-border/70 px-5 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                      <div>
                        <h2 className="font-display text-lg font-semibold text-foreground">Your events</h2>
                        <p className="mt-1 text-sm text-muted-foreground">Manage listings, attendees and ticket performance.</p>
                      </div>
                      <Button asChild variant="outline" size="sm" className="w-fit rounded-xl">
                        <Link to="/events/new"><Plus className="mr-2 h-4 w-4" /> New event</Link>
                      </Button>
                    </div>

                    {events.length === 0 ? (
                      <div className="px-6 py-14 text-center">
                        <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-primary/10 text-primary"><Ticket className="h-6 w-6" /></div>
                        <h3 className="font-semibold text-foreground">Your first event starts here</h3>
                        <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-muted-foreground">Create an event, set up your ticket types and start welcoming attendees.</p>
                        <Button asChild className="mt-5 rounded-xl"><Link to="/events/new"><Plus className="mr-2 h-4 w-4" /> Create your first event</Link></Button>
                      </div>
                    ) : (
                      <div className="divide-y divide-border/70">
                        {events.map((event) => {
                          const stats = statsByEvent[event.id] ?? { sold: 0, revenueKobo: 0 };
                          const eventDate = new Date(event.start_datetime);
                          return (
                            <article key={event.id} className="flex flex-col gap-4 px-5 py-5 transition-colors hover:bg-muted/30 sm:flex-row sm:items-center sm:px-6">
                              <div className="h-24 w-full shrink-0 overflow-hidden rounded-xl bg-muted sm:w-32">
                                {event.cover_image_url ? (
                                  <img src={event.cover_image_url} alt="" loading="lazy" className="h-full w-full object-cover" />
                                ) : (
                                  <div className="grid h-full w-full place-items-center text-muted-foreground/50"><Ticket className="h-7 w-7" /></div>
                                )}
                              </div>
                              <div className="min-w-0 flex-1">
                                <div className="mb-2 flex flex-wrap items-center gap-2">
                                  <StatusBadgeSmall status={event.status} />
                                  {event.event_series?.title && <span className="text-xs text-muted-foreground">{event.event_series.title}</span>}
                                </div>
                                <h3 className="truncate font-semibold text-foreground">
                                  <Link to="/events/$eventId/edit" params={{ eventId: event.id }} className="hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{event.title}</Link>
                                </h3>
                                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                                  <span className="inline-flex items-center gap-1"><MapPin className="h-3.5 w-3.5" />{event.city}</span>
                                  <span className="inline-flex items-center gap-1"><CalendarDays className="h-3.5 w-3.5" />{formatDateShort(eventDate)}</span>
                                  <span className="inline-flex items-center gap-1"><Clock className="h-3.5 w-3.5" />{eventDate.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit" })}</span>
                                </div>
                                <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs">
                                  <span className="font-medium text-foreground">{stats.sold.toLocaleString()} tickets sold</span>
                                  <span className="text-muted-foreground">{formatNaira(stats.revenueKobo)} gross sales</span>
                                </div>
                              </div>
                              <div className="flex shrink-0 flex-wrap gap-2 sm:justify-end">
                                {event.status === "published" && (
                                  <Button asChild variant="outline" size="sm" className="rounded-lg"><Link to="/events/$eventId/scan" params={{ eventId: event.id }}><QrCode className="mr-1.5 h-3.5 w-3.5" /> Scan</Link></Button>
                                )}
                                <Button asChild variant="outline" size="sm" className="rounded-lg"><Link to="/events/$eventId/attendees" params={{ eventId: event.id }}><Users className="mr-1.5 h-3.5 w-3.5" /> Attendees</Link></Button>
                                <Button asChild variant="ghost" size="sm" className="rounded-lg"><Link to="/events/$eventId/edit" params={{ eventId: event.id }}>Manage <ArrowRight className="ml-1.5 h-3.5 w-3.5" /></Link></Button>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  <aside className="space-y-5">
                    <section className="rounded-2xl border border-border/80 bg-card p-5 shadow-sm">
                      <h2 className="font-semibold text-foreground">Quick actions</h2>
                      <p className="mt-1 text-sm text-muted-foreground">Common tasks, one click away.</p>
                      <div className="mt-4 space-y-2">
                        <Link to="/events/new" className="flex items-center justify-between rounded-xl border border-border/70 p-3 text-sm font-medium transition-colors hover:border-primary/40 hover:bg-muted/40"><span className="flex items-center gap-3"><Plus className="h-4 w-4 text-primary" /> Create an event</span><ArrowRight className="h-4 w-4 text-muted-foreground" /></Link>
                        {upcomingEvents[0] && <Link to="/events/$eventId/attendees" params={{ eventId: upcomingEvents[0].id }} className="flex items-center justify-between rounded-xl border border-border/70 p-3 text-sm font-medium transition-colors hover:border-primary/40 hover:bg-muted/40"><span className="flex items-center gap-3"><Users className="h-4 w-4 text-primary" /> View attendees</span><ArrowRight className="h-4 w-4 text-muted-foreground" /></Link>}
                        <Link to="/account" className="flex items-center justify-between rounded-xl border border-border/70 p-3 text-sm font-medium transition-colors hover:border-primary/40 hover:bg-muted/40"><span className="flex items-center gap-3"><Settings className="h-4 w-4 text-primary" /> Account settings</span><ArrowRight className="h-4 w-4 text-muted-foreground" /></Link>
                      </div>
                    </section>

                    <section className="rounded-2xl border border-border/80 bg-card p-5 shadow-sm">
                      <div className="flex items-center gap-2"><Shield className="h-4 w-4 text-primary" /><h2 className="font-semibold text-foreground">Organizer status</h2></div>
                      {latestApp ? (
                        <>
                          <div className="mt-4 flex items-center gap-2"><StatusBadgeSmall status={latestApp.status} /><span className="text-xs text-muted-foreground">Submitted {formatDate(latestApp.created_at)}</span></div>
                          <p className="mt-3 text-sm leading-6 text-muted-foreground">{latestApp.status === "approved" ? "Your organizer application is approved. You can manage your events here." : latestApp.status === "pending" ? "Your application is being reviewed. We'll update your account when the review is complete." : "Your application needs attention. Review the feedback and update your details."}</p>
                          {latestApp.status !== "approved" && <Button asChild variant="outline" size="sm" className="mt-4 w-full rounded-xl"><Link to="/account">Review application</Link></Button>}
                        </>
                      ) : (
                        <p className="mt-3 text-sm leading-6 text-muted-foreground">Your organizer workspace is active. Keep your event details and payout information up to date.</p>
                      )}
                    </section>
                  </aside>
                </div>
              </>
            ) : (
              <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1.35fr)_minmax(280px,0.65fr)]">
                <section className="overflow-hidden rounded-2xl border border-border/80 bg-card shadow-sm">
                  <div className="p-6 sm:p-8">
                    <div className="mb-5 inline-flex items-center gap-2 rounded-full bg-primary/10 px-3 py-1.5 text-xs font-semibold text-primary"><Ticket className="h-3.5 w-3.5" /> Your TixNaija account</div>
                    <h2 className="font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">Your next great experience is one ticket away.</h2>
                    <p className="mt-3 max-w-xl text-sm leading-6 text-muted-foreground">Discover events around you, keep your tickets together and get ready for your next outing.</p>
                    <div className="mt-6 flex flex-wrap gap-3">
                      <Button asChild className="rounded-xl"><Link to="/browse">Explore events <ArrowRight className="ml-2 h-4 w-4" /></Link></Button>
                      <Button asChild variant="outline" className="rounded-xl"><Link to="/tickets"><Ticket className="mr-2 h-4 w-4" /> My tickets</Link></Button>
                    </div>
                  </div>
                  <div className="grid gap-3 border-t border-border/70 bg-muted/20 p-5 sm:grid-cols-2 sm:p-6">
                    <Link to="/tickets" className="rounded-xl border border-border/70 bg-card p-4 transition-colors hover:border-primary/40"><Ticket className="mb-3 h-5 w-5 text-primary" /><span className="block font-medium text-foreground">Ticket wallet</span><span className="mt-1 block text-xs text-muted-foreground">View your purchases and event passes.</span></Link>
                    <Link to="/notifications" className="rounded-xl border border-border/70 bg-card p-4 transition-colors hover:border-primary/40"><Bell className="mb-3 h-5 w-5 text-primary" /><span className="block font-medium text-foreground">Notifications</span><span className="mt-1 block text-xs text-muted-foreground">Stay up to date with your account.</span></Link>
                  </div>
                </section>

                <aside className="space-y-5">
                  <section className="rounded-2xl border border-border/80 bg-card p-5 shadow-sm">
                    <h2 className="font-semibold text-foreground">Become an organizer</h2>
                    <p className="mt-2 text-sm leading-6 text-muted-foreground">Host your own event, create ticket types and manage attendees from one workspace.</p>
                    {latestApp ? (
                      <div className="mt-4 rounded-xl bg-muted/50 p-3">
                        <div className="flex items-center gap-2"><StatusBadgeSmall status={latestApp.status} /><span className="text-xs text-muted-foreground">Application status</span></div>
                        <p className="mt-2 text-xs leading-5 text-muted-foreground">{latestApp.status === "pending" ? "Your application is under review." : latestApp.status === "approved" ? "Your organizer access is approved." : "Your application was not approved. Check your account for details."}</p>
                      </div>
                    ) : null}
                    <Button asChild className="mt-4 w-full rounded-xl"><Link to="/account">{latestApp ? "View organizer application" : "Get started"}</Link></Button>
                  </section>
                  <section className="rounded-2xl border border-border/80 bg-card p-5 shadow-sm">
                    <h2 className="font-semibold text-foreground">Need a hand?</h2>
                    <p className="mt-2 text-sm leading-6 text-muted-foreground">Get help with tickets, payments or your account.</p>
                    <Button asChild variant="outline" className="mt-4 w-full rounded-xl"><Link to="/support">Contact support</Link></Button>
                  </section>
                </aside>
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

function StatusBadgeSmall({ status }: { status: string }) {
  const map: Record<string, { label: string; className: string }> = {
    draft: { label: "Draft", className: "bg-muted text-muted-foreground" },
    published: { label: "Live", className: "bg-primary/10 text-primary border-primary/20" },
    cancelled: { label: "Cancelled", className: "bg-destructive/10 text-destructive border-destructive/20" },
    postponed: { label: "Postponed", className: "bg-amber-500/10 text-amber-500 border-amber-500/20" },
    completed: { label: "Ended", className: "bg-secondary text-secondary-foreground" },
  };
  const cfg = map[status] ?? map.draft;
  return (
    <span className={`inline-flex items-center gap-1 rounded border ${cfg.className} px-2 py-0.5 text-[9px] uppercase font-medium`}>
      {cfg.label}
    </span>
  );
}