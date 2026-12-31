import { useCachedJson } from "@/lib/cached-fetch";
import { usePermissions } from "@/lib/use-permission";

/**
 * The user accounts, for the screens that turn a user id into a name or offer a
 * person to pick. GET /api/users needs users:read, so someone without it is not
 * asked on their behalf: the answer was a 403 on every open.
 */
export function useUsersList<T>(want = true, ttlSeconds?: number) {
  const { hasPermission } = usePermissions();
  return useCachedJson<T>(want && hasPermission("users", "read") ? "/api/users" : null, ttlSeconds);
}
