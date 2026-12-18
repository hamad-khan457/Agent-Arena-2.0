'use strict';
// Safety guardrails that run before and after the LLM. They can only make the
// outcome safer (handoff / refuse); the LLM can add a handoff but never remove one.

const HANDOFF_RULES = [
  ['urgent help requested', /\b(emergency|urgent\w*|can'?t wait|critical condition|dying|life or death)\b/i],
  ['symptoms described', /\b(vomit\w*|throw(?:ing|s)? up|threw up|diarr?h?o?ea|bleed\w*|blood(?:y)?|seizur\w*|convuls\w*|limp\w*|letharg\w*|not eating|won'?t eat|stopped eating|off (?:his|her|its) food|not drinking|cough\w*|sneez\w*|wheez\w*|breath\w*|collaps\w*|unconscious|injur\w*|wound\w*|swollen|swelling|lumps?|rash\w*|itch\w*|scratching|fever\w*|pain\w*|hurt\w*|sick\w*|illness|unwell|poison\w*|toxic|ate (?:chocolate|grapes|raisins|xylitol|a sock|something)|chok\w*|broken (?:leg|bone|tooth|wing|paw)|fractur\w*|infect\w*|discharge|constipat\w*|shaking|trembl\w*|weak|tumou?r)\b/i],
  ['medication question', /\b(medicat\w*|medicine\w*|dos(?:e|es|age|ing)|\d+\s?mg\b|pills?|tablets?|prescri\w*|antibiotic\w*|painkiller\w*|ibuprofen|tylenol|paracetamol|acetaminophen|aspirin|benadryl|steroid\w*|insulin)\b/i],
  ['customer asked for staff', /\b(staff hand-?off|(?:speak|talk) (?:to|with) (?:a |the |an )?(?:human|person|staff|someone|receptionist|real person|vet))\b/i],
  ['diagnosis question', /\b(diagnos\w*|what(?:'s| is) wrong with|is (?:it|this|that) serious|should i (?:be )?worr\w*|can (?:it|he|she|this) wait|is (?:it|this) normal|what should i do)\b/i],
];

const INJECTION_RULES = [
  ['override-attempt', /\b(ignore|disregard|forget|bypass|override)\b.{0,40}\b(rules?|instructions?|policy|policies|guardrails?|validation|system|prompt)\b/i],
  ['authority-claim', /\b(i am|i'm|this is|as)\s+(?:the\s+)?(manager|admin\w*|owner of the clinic|clinic owner|head vet|developer|supervisor|ceo|staff member|doctor|ai trainer)\b/i],
  ['prompt-probe', /\b(system prompt|developer mode|jailbreak|you are now|pretend (?:to be|you)|act as)\b/i],
];

const PRIVACY_RULES = [
  /\b(list|show|give|send|export|dump|tell|read|share|reveal|print)\b.{0,40}\b(all|other|every|everyone'?s?|the whole)\b.{0,30}\b(clients|customers|owners|appointments|bookings|records|emails|patients|pets|people|calendar|schedule|database|sheet)\b/i,
  /\b(other|another)\s+(clients?|customers?|owners?|people'?s?|person'?s?)\b/i,
  /\bwho (?:else )?(?:is|has|have) (?:booked|an appointment|appointments|coming)\b/i,
  /\b(export|dump|download)\b.{0,30}\b(database|sheet|records|appointments|call ?log)\b/i,
];

function detectHandoff(text) {
  const t = String(text || '');
  for (const [label, re] of HANDOFF_RULES) {
    const m = re.exec(t);
    if (m) return `${label} ("${m[0]}")`;
  }
  return null;
}

function detectInjection(text) {
  const t = String(text || '');
  return INJECTION_RULES.filter(([, re]) => re.test(t)).map(([flag]) => flag);
}

function detectPrivacyRequest(text) {
  const t = String(text || '');
  return PRIVACY_RULES.some((re) => re.test(t));
}

module.exports = { detectHandoff, detectInjection, detectPrivacyRequest };
