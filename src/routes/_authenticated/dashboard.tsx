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
  const { data, isLoading, error } = useQuery({
    queryKey: ["my-events"],
    queryFn: fetchMyEvents,
  });

  const isOrganizer = data?.profile?.is_organizer ?? false;
  const isAdmin = data?.isAdmin ?? false;
  const isCustomerCare = data?.isCustomerCare ?? false;
  const latestApp = data?.latestApp ?? null;

  return (
    <main className="min-h-screen bg-background py-12">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Header */}
        <header className="border-b border-border/60 bg-card/50 backdrop-blur-sm mb-8">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-lg bg-primary/10 flex items-center justify-center">
                <Zap className="h-5 w-5 text-primary" aria-hidden />
              </div>
              <div>
                <h1 className="font-display text-xl font-bold tracking-tight text-foreground">
                  Dashboard
                </h1>
                <p className="text-sm text-muted-foreground">
                  Welcome back{data?.profile?.full_name ? `, ${data.profile.full_name}` : ""}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              {isCustomerCare || (isAdmin && (
                <Button variant="outline" size="sm" className="text-sm py-2 px-4">
                  <Link to="/support" className="hover:text-foreground">
                    Support portal
                  </Link>
                </Button>
              )))}
              {isAdmin && (
                <>
                  <Button variant="outline" size="sm" className="text-sm py-2 px-4">
                    <Link to="/admin" className="hover:text-foreground">
                      Admin panel
                    </Link>
                  </Button>
                  <Button variant="outline" size="sm" className="text-sm py-2 px-4">
                    <Link to="/admin/organizer-applications" className="hover:text-foreground">
                      Review apps
                    </Link>
                  </Button>
                </>
              )}
              {isOrganizer && (
                <Button size="sm" className="bg-primary px-4 py-2 text-sm font-medium">
                  <Link to="/events/new" className="hover:bg-primary/90">
                    <Plus className="mr-2 h-4 w-4 inline-block align-middle" />
                    New event
                  </Link>
                </Button>
              )}
            </div>
          </div>
        </header>

        {/* Content */}
        <div className="grid gap-8 md:grid-cols-2 lg:grid-cols-3">
          {/* Overview Card */}
          <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <div className="p-6 md:p-8">
              <h2 className="font-display text-lg font-semibold text-foreground mb-4">
                Quick overview
              </h2>
              <p className="text-muted-foreground text-sm leading-relaxed">
                Manage your events, track sales, and grow your organizer presence.
              </p>

              {/* Organizer status badge */}
              {isOrganizer && latestApp && (
                <div className="mb-6 rounded-xl p-5 bg-card/50 border border-border/40">
                  <div className="flex items-start gap-3">
                    <StatusBadgeSmall status={latestApp.status} />
                    <div className="flex-1">
                      <p className="font-medium text-foreground">
                        {latestApp.status === "pending"
                          ? "Application pending review"
                          : latestApp.status === "rejected"
                          ? "Application not approved"
                          : "Application approved"}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Submitted {formatDate(latestApp.created_at)}
                      </p>
                    </div>
                  </div>
                  {latestApp.status !== "approved" && (
                    <Button variant="outline" size="sm" className="mt-3 w-full text-xs">
                      <Link to="/account" className="hover:text-primary">
                        Manage application
                      </Link>
                    </Button>
                  )}
                </div>
              )}

              {/* CTA Buttons */}
              <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {latestApp?.status !== "approved" && (
                  <Button size="sm" className="bg-primary hover:bg-primary/90">
                    <Link to="/account">Become an organizer</Link>
                  </Button>
                )}
                <Button variant="outline" size="sm" className="border-border/50 hover:bg-secondary/60">
                  <Link to="/browse">Explore events</Link>
                </Button>
              </div>
            </div>
          </div>

          {/* Toolkit Grid */}
          <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <div className="p-6 md:p-8">
              <h2 className="font-display text-lg font-semibold text-foreground mb-6">Toolkit</h2>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {[
                  { icon: Ticket, title: "Ticket Tiers", desc: "Create Early Bird, VIP, and GA tiers with custom pricing." },
                  { icon: BarChart2, title: "Live Analytics", desc: "Track sales, revenue, and capacity in real-time." },
                  { icon: QrCode, title: "QR Scanning", desc: "Check in attendees instantly with our built-in scanner." },
                  { icon: Users, title: "Comp Tickets", desc: "Issue free tickets to guests, press, or VIPs easily." },
                ].map((f) => (
                  <div
                    key={f.title}
                    className="rounded-xl border border-border/40 bg-secondary/20 p-4 hover:border-border transition-colors"
                  >
                    <div className="inline-grid h-10 w-10 place-items-center rounded-lg bg-secondary/30 text-foreground mb-3">
                      <f.icon className="h-5 w-5" aria-hidden />
                    </div>
                    <h3 className="font-semibold text-foreground">{f.title}</h3>
                    <p className="text-xs text-muted-foreground line-clamp-2">{f.desc}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Events Section (Organizer only) */}
        {isOrganizer && (
          <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
            <div className="p-6 md:p-8 border-b border-border/30">
              <h2 className="font-display text-xl font-semibold text-foreground">
                Your events
              </h2>
              <p className="text-muted-foreground text-sm">
                Events you've created and are currently selling tickets for.
              </p>
            </div>
            <div className="p-6 md:p-8">
              {data?.events.length === 0 && (
                <div className="text-center py-12">
                  <Ticket
                    className="mb-4 h-12 w-12 text-muted-foreground/30 mx-auto"
                    aria-hidden
                  />
                  <h3 className="font-display text-xl font-medium mb-3">
                    Your stage is empty
                  </h3>
                  <p className="text-muted-foreground">
                    Create your first event and start selling tickets.
                  </p>
                  <Button size="lg" className="bg-primary hover:bg-primary/90">
                    <Link to="/events/new">
                      <Plus className="mr-2 h-4 w-4 inline-block align-middle" />
                      Create your first event
                    </Link>
                  </Button>
                </div>
              )}
              {data?.events.map((ev) => {
                const stats = data.statsByEvent[ev.id] ?? { sold: 0, revenueKobo: 0 };
                const evDate = new Date(ev.start_datetime);
                return (
                  <article
                    key={ev.id}
                    className="group rounded-2xl border border-border/40 bg-card shadow-sm hover:border-primary/30 transition-colors mb-5"
                  >
                    <div className="overflow-hidden rounded-xl">
                      {ev.cover_image_url ? (
                        <img
                          src={ev.cover_image_url}
                          alt={ev.title}
                          className="h-64 w-full object-cover transition-transform duration-500 group-hover:scale-105"
                        />
                      ) : (
                        <div
                          className="h-64 w-full flex items-center justify-center bg-secondary/30"
                        >
                          <Ticket className="h-8 w-8 text-muted-foreground/40" aria-hidden />
                        </div>
                      )}
                    </div>

                    <div className="p-5">
                      <div className="flex flex-wrap items-center gap-2 mb-3">
                        {ev.event_series?.title && (
                          <span className="text-xs font-medium uppercase tracking-widest text-primary/70">
                            {ev.event_series.title}
                          </span>
                        )}
                        <StatusBadgeSmall status={ev.status} />
                      </div>

                      <h3 className="font-display text-base font-medium line-clamp-2">
                        <Link
                          to="/events/$eventId/edit"
                          params={{ eventId: ev.id }}
                          className="hover:text-primary transition-colors"
                        >
                          {ev.title}
                        </Link>
                      </h3>

                      <div className="flex flex-col sm:flex-row items-center gap-2 text-xs text-muted-foreground">
                        <span>
                          <MapPin className="mr-1 h-3 w-3 align-middle" aria-hidden />
                          {ev.city}
                        </span>
                        <span>
                          <CalendarDays className="mr-1 h-3 w-3 align-middle" aria-hidden />
                          {formatDateShort(evDate)}
                        </span>
                        <span>
                          <Clock className="mr-1 h-3 w-3 align-middle" aria-hidden />
                          {evDate.toLocaleTimeString("en-NG", {
                            hour: "numeric",
                            minute: "2-digit",
                          })}
                        </span>
                      </div>

                      <p className="mt-2 text-muted-foreground line-clamp-2">
                        {stats.sold} tickets sold • {formatNaira(stats.revenueKobo)}
                      </p>

                      <div className="mt-4 pt-4 border-t border-border/30 flex flex-wrap gap-2">
                        {ev.status === "published" && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="text-xs py-1 px-3"
                          >
                            <Link
                              to="/events/$eventId/scan"
                              params={{ eventId: ev.id }}
                              className="hover:text-primary"
                            >
                              <QrCode className="mr-1 h-3 w-3 inline-block align-middle" />
                              QR Scanner
                            </Link>
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          className="text-xs py-1 px-3"
                        >
                          <Link
                            to="/events/$eventId/attendees"
                            params={{ eventId: ev.id }}
                            className="hover:text-primary"
                          >
                            <Users className="mr-1 h-3 w-3 inline-block align-middle" />
                            Attendees
                          </Link>
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className="text-xs py-1 px-3"
                        >
                          <Link
                            to="/events/$eventId/analytics"
                            params={{ eventId: ev.id }}
                            className="hover:text-primary"
                          >
                            <BarChart2 className="mr-1 h-3 w-3 inline-block align-middle" />
                            Analytics
                          </Link>
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className="text-xs py-1 px-3"
                        >
                          <Link
                            to="/events/$eventId/edit"
                            params={{ eventId: ev.id }}
                            className="hover:text-primary"
                          >
                            <FileEdit className="mr-1 h-3 w-3 inline-block align-middle" />
                            Edit
                          </Link>
                        </Button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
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