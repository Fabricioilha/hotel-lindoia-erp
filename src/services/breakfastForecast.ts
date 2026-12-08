import type { ReservationDirectoryEntry } from '../types/housekeeping';
import { isStandaloneBreakfast, roomChargePayments, stayBreakfastCountOnDate, type GuestStay, type RoomCharge } from '../types/reception';
import { reservationGuestCount, stayCheckOutDate } from './reservationAnalytics';
import { hotelClock, HOTEL_BREAKFAST_END_TIME } from './hotelSchedule';

export function breakfastForecastDay(now: Date) {
  const { date, time } = hotelClock(now);
  if (time < HOTEL_BREAKFAST_END_TIME) return { date, isTomorrow: false };
  const tomorrow = new Date(`${date}T00:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  return { date: tomorrow.toISOString().slice(0, 10), isTomorrow: true };
}

export interface BreakfastForecastBreakdown {
  guests: number;
  walkIns: number;
  total: number;
}

export function breakfastBreakdownOnDate(
  date: string,
  stays: Record<string, GuestStay>,
  reservations: Record<string, ReservationDirectoryEntry>,
  charges: Record<string, RoomCharge>,
): BreakfastForecastBreakdown {
  const rooms = new Map<string, { start: string; source: string; included: number }>();
  const add = (roomNumber: string, start: string, end: string, source: string, included: number) => {
    const room = roomNumber.trim();
    // O café pertence à noite anterior, inclusive na manhã da saída.
    if (!room || start >= date || date > end) return;
    const current = rooms.get(room);
    if (!current || current.start <= start) rooms.set(room, { start, source, included });
  };

  for (const reservation of Object.values(reservations)) {
    if ((reservation.status !== 'confirmada' && reservation.status !== 'hospedado')
      || reservation.channel === 'rotativo' || !reservation.checkInDate || !reservation.checkOutDate) continue;
    add(reservation.roomNumber, reservation.checkInDate, reservation.checkOutDate, 'reservation:' + reservation.id,
      reservation.breakfastIncluded ? Math.max(1, reservationGuestCount(reservation)) : 0);
  }
  for (const stay of Object.values(stays)) {
    if (stay.kind !== 'hospede' || stay.status !== 'hospedado') continue;
    add(stay.roomNumber, stay.checkInDate, stayCheckOutDate(stay), 'stay:' + stay.id, stayBreakfastCountOnDate(stay, date));
  }

  const eligibleSources = new Set([...rooms.values()].map((room) => room.source));
  let guestExtras = 0;
  let walkIns = 0;
  for (const charge of Object.values(charges)) {
    if (charge.kind !== 'cafe_avulso') continue;
    if ((charge.validFrom ?? charge.date) > date || date > (charge.validThrough ?? charge.date)) continue;
    if (charge.payments && Object.keys(charge.payments).length > 0 && roomChargePayments(charge).length === 0) continue;
    const qty = Math.max(1, Math.trunc(charge.quantity ?? 1));
    if (isStandaloneBreakfast(charge)) {
      walkIns += qty;
    } else if (eligibleSources.has(charge.sourceType + ':' + charge.sourceId)) {
      guestExtras += qty;
    }
  }
  const guests = [...rooms.values()].reduce((total, room) => total + room.included, guestExtras);
  return { guests, walkIns, total: guests + walkIns };
}

export function breakfastsOnDate(
  date: string,
  stays: Record<string, GuestStay>,
  reservations: Record<string, ReservationDirectoryEntry>,
  charges: Record<string, RoomCharge>,
): number {
  return breakfastBreakdownOnDate(date, stays, reservations, charges).total;
}
