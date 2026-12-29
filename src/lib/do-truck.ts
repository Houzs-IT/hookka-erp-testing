/**
 * Put one lorry and driver on every delivery order of a packing list. Sent
 * together: such a save writes only its own order's row. Returns the numbers of
 * the orders that were not saved.
 */
export async function saveTruckOnOrders(
  orders: { id: string; doNo: string }[],
  truck: { providerId: string | null; vehicleId: string | null; driverId: string | null },
): Promise<string[]> {
  const saved = await Promise.all(
    orders.map((d) =>
      fetch(`/api/delivery-orders/${encodeURIComponent(d.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(truck),
      }).then((res) => res.ok, () => false),
    ),
  );
  return orders.filter((_, i) => !saved[i]).map((d) => d.doNo);
}
