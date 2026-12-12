// Plain helpers the page files share, kept out of the component files so React fast refresh
// works (the hub keeps them beside the components: MeetingsCalendar, MeetingsAdmin, MeetingsDialogs).
import { ROOM_COLORS, ms, startOfDay, type Closure, type Meeting, type Room } from "./meetings";

export type RoomColumn = { id: number | null; name: string; color: string; openHours?: { days: number[]; fromHour: number; toHour: number } };

export function buildRoomColumns(rooms: Room[], meetings: Meeting[], days: number[]): RoomColumn[] {
  const shownMeetings = meetings.filter((meeting) => days.includes(startOfDay(ms(meeting.start))));
  const hasOnlineMeetings = shownMeetings.some((meeting) => !meeting.roomId);
  return [
    ...rooms.filter((room) => room.active || shownMeetings.some((meeting) => meeting.roomId === room.id))
      .map((room) => ({ id: room.id, name: room.name, color: room.color, openHours: { days: room.open_days, fromHour: room.open_from, toHour: room.open_to } })),
    ...(hasOnlineMeetings ? [{ id: null, name: "Online", color: "var(--color-text-tertiary)" }] : []),
  ];
}

export type RoomForm = {
  id: number | null; name: string; location: string; address: string; floor: string; seats: number; equipment: string[]; days: number[]; openFrom: number; openTo: number;
  color: string; bufferMin: number; maxHours: number; advanceDays: number; active: boolean; closures: Closure[];
};
export const roomForm = (room: Room | null, count: number): RoomForm =>
  room
    ? { id: room.id, name: room.name, location: room.location, address: room.address ?? "", floor: room.floor, seats: room.seats, equipment: room.equipment, days: room.open_days, openFrom: room.open_from, openTo: room.open_to, color: room.color, bufferMin: room.buffer_min, maxHours: room.max_hours, advanceDays: room.advance_days, active: room.active, closures: room.closures }
    : { id: null, name: "", location: "Head office", address: "", floor: "", seats: 6, equipment: [], days: [1, 2, 3, 4, 5], openFrom: 9, openTo: 18, color: ROOM_COLORS[count % ROOM_COLORS.length], bufferMin: 0, maxHours: 0, advanceDays: 0, active: true, closures: [] };

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
