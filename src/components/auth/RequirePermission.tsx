// ---------------------------------------------------------------------------
// <RequirePermission> — route-level (resource, action) gate (P3.6).
//
// Wrap any element that should only render when the current user holds the
// named permission. On a miss we redirect (default /dashboard) so the user
// lands somewhere they can use, instead of staring at a half-rendered shell
// while the API 403s every fetch.
//
//   <RequirePermission resource="accounting" action="read">
//     <AccountingPage />
//   </RequirePermission>
//
// Loading: while the permission set is still being fetched on first paint we
// render `null` (avoids a flash of redirect or fallback). The permission set
// is stale-while-revalidate cached, so this only happens on first session
// visit — every navigation after that is synchronous.
// ---------------------------------------------------------------------------
import { Navigate, useLocation } from "react-router-dom";
import { areaWords } from "@/lib/error-words";
import { usePermissions } from "@/lib/use-permission";
import { useSayWhyMoved } from "./use-say-why-moved";
import { onPhonePage } from "@/lib/phone-page";
import NoAccess from "./NoAccess";
import AccessNotLoaded from "./AccessNotLoaded";

type Props = {
  resource: string;
  action: string;
  /**
   * Where to send users without permission. Defaults to the role's own home,
   * as decided by the server.
   *
   * It used to default to /dashboard, which stopped being safe the moment the
   * dashboard became Management + Super Admin only: a denied route sent the
   * user to another denied route. Now that /dashboard is itself guarded, that
   * default would also have been a redirect loop.
   */
  redirectTo?: string;
  /** If set, render this instead of redirecting on a miss. */
  fallback?: React.ReactNode;
  children: React.ReactNode;
};

export default function RequirePermission({
  resource,
  action,
  redirectTo,
  fallback,
  children,
}: Props) {
  const { hasPermission, loading, failed, home } = usePermissions();
  const location = useLocation();

  // Not for the landing pages, where the move is the normal way home.
  const bounced = !loading && fallback === undefined && !hasPermission(resource, action) && !["/", "/dashboard"].includes(location.pathname);
  const phone = onPhonePage();
  useSayWhyMoved(bounced && !phone ? `You don't have access to ${areaWords(resource)}. Ask a Super Admin if you need it. You are back on your home page.` : null);

  // First-load — no cached set yet. Render nothing rather than briefly
  // bouncing the user to /dashboard while the fetch is in flight.
  if (loading) return failed ? <AccessNotLoaded /> : null;

  if (!hasPermission(resource, action)) {
    if (fallback !== undefined) return <>{fallback}</>;
    // The landing pages still move home.
    if (bounced && phone) return <NoAccess area={areaWords(resource)} />;
    return (
      <Navigate
        to={redirectTo ?? home}
        replace
        state={{ from: location.pathname + location.search }}
      />
    );
  }

  return <>{children}</>;
}
