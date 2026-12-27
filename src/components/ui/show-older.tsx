/** The quiet button under a capped list (lib/use-older-list.ts). Nothing when there is nothing older. */
export function ShowOlder({ list }: { list: { hasOlder: boolean; loadingOlder: boolean; olderFailed: boolean; searchFailed: boolean; showOlder: () => void } }) {
  if (list.searchFailed) {
    return <p role="alert" className="py-2 text-center text-xs text-[#9A3A2D]">Couldn&apos;t search the older records. Type again to retry.</p>;
  }
  if (!list.hasOlder) return null;
  return (
    <div className="flex justify-center">
      <button type="button" onClick={list.showOlder} disabled={list.loadingOlder} className="min-h-11 px-3 text-sm font-semibold text-[#6B5C32] underline">
        {list.loadingOlder ? "Loading…" : list.olderFailed ? "Couldn't load older records. Try again" : "Show older"}
      </button>
    </div>
  );
}
