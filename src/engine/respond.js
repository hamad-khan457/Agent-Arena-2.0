'use strict';
// Customer-facing wording. Every sentence here is filled from tool results,
// never from model output, so the assistant cannot claim a booking that the
// Calendar/Sheets tools did not confirm.

const { stampDate, stampTime, prettyDate, prettyTime, formatStamp } = require('./time');

const GENERIC_VERIFICATION_FAILURE = 'We could not verify a booking with that reference and email address. Please check both and try again, or contact the clinic for help.';

function tzLabel(config) {
  return `${config.timezone}, UTC${config.utcOffset.replace('-', '−')}`;
}

function slotLabel(start, end) {
  return `${prettyDate(stampDate(start))}, ${prettyTime(stampTime(start))}–${prettyTime(stampTime(end))}`;
}

/** Public view of an appointment (only ever returned to its verified owner). */
function appointmentView(appt, config) {
  const start = appt.start;
  const end = appt.end;
  return {
    reference: appt.reference,
    owner_name: appt.owner_name,
    email: appt.email,
    pet_name: appt.pet_name,
    species: appt.species,
    service_id: appt.service_id,
    service: appt.service_name,
    provider: appt.provider,
    date: stampDate(start),
    start_time: stampTime(start),
    end_time: stampTime(end),
    start_local: formatStamp(start),
    end_local: formatStamp(end),
    timezone: config.timezone,
    utc_offset: config.utcOffset,
    date_pretty: prettyDate(stampDate(start)),
    time_pretty: `${prettyTime(stampTime(start))}–${prettyTime(stampTime(end))}`,
    status: appt.status,
  };
}

function alternativesText(alts) {
  if (!alts || !alts.length) return ' I could not find another free slot in the next two clinic working days, so please suggest another date.';
  const list = alts.map((a, i) => `${i + 1}) ${slotLabel(a.start, a.end)}`).join('; ');
  return ` Available alternatives: ${list}. Reply with the one you prefer (nothing is booked until you confirm).`;
}

const T = {
  booked: (v, config) => `Booked! Reference ${v.reference}: ${v.service} for ${v.pet_name} (${v.species}) with ${v.provider} on ${v.date_pretty} at ${v.time_pretty} (${tzLabel(config)}). Keep this reference and your email to cancel or reschedule.`,
  canceled: (v, config) => `Canceled. Appointment ${v.reference} (${v.service} for ${v.pet_name} on ${v.date_pretty} at ${v.time_pretty}, ${tzLabel(config)}) has been removed from the calendar.`,
  rescheduled: (v, config) => `Rescheduled. ${v.reference} is now ${v.service} for ${v.pet_name} with ${v.provider} on ${v.date_pretty} at ${v.time_pretty} (${tzLabel(config)}). Your reference stays the same.`,
  unavailable: (reason, alts) => `Sorry, that slot is not available: ${reason}${alternativesText(alts)}`,
  handoff: () => 'Thank you for letting us know. This needs a member of our clinic staff, so I have passed your message to the team and have not booked anything. I cannot give medical advice. If your pet seems unwell or this is urgent, please call the clinic or your nearest emergency veterinary hospital now.',
  privacy: () => 'I cannot share other clients\' information or records. I can help you book, cancel or reschedule your own appointment; for an existing booking please include its reference and the email used to book.',
  unsupported: (what, suggestion) => `Sorry, we cannot book ${what} through the front desk.${suggestion ? ` ${suggestion}` : ''} Would you like a member of staff to contact you? Reply "staff handoff" and we will pass your request on.`,
  needInfo: (items) => `I can help with that. To continue I still need: ${items.join('; ')}. Please send one complete message with these details.`,
  conflict: (list) => `Some details do not match, so I have not changed anything: ${list.join('; ')}. Which is correct?`,
  info: (config) => `${config.name} is open ${config.clinicDays.join(', ')} ${hm(config.open)}-${hm(config.close)} (${config.timezone}), ${lunchText(config)}; holiday closure: ${config.holidays.join(', ') || 'none'}. Services: ${Object.values(config.services).map((s) => `${s.name} (${s.species.join('/')}, ${s.durationMin} min)`).join('; ')}. Tell me the owner name, email, pet name, species, service and exact date and time to book.`,
  other: () => 'I can book, cancel or reschedule an appointment. Please tell me what you would like to do, with the owner name, email, pet name, species, service and exact date and time (for cancellations: your reference and email).',
};

function lunchText(config) {
  const p = Object.values(config.providers).find((x) => x.lunchStart !== null);
  return p ? `no appointments during lunch ${hm(p.lunchStart)}-${hm(p.lunchEnd)}` : 'no lunch closure';
}

function hm(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

module.exports = { T, GENERIC_VERIFICATION_FAILURE, appointmentView, slotLabel, tzLabel };
