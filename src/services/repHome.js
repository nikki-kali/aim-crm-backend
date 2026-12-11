// "Needs you today" on the sales rep app's Home screen.
// staleLeads: not contacted in 5+ days (not Won/Lost); waitingWon: marked Won
// 7+ days ago with no case yet; shipped: the rep's doctors' cases that
// shipped on the latest day the sync has.
function buildNeedsYou({ staleLeads = [], waitingWon = [], shipped = [] }) {
  return [
    ...staleLeads.map((l) => ({
      kind: 'follow-up',
      text: `${l.doctor_name}: follow up (${l.days} days since last contact)`,
      leadId: l.id,
    })),
    ...waitingWon.map((l) => ({
      kind: 'waiting-first-case',
      text: `${l.doctor_name}: marked Won ${l.days} days ago, no case yet`,
      leadId: l.id,
    })),
    ...shipped.map((s) => ({
      kind: 'shipped',
      text: `${s.doctor_name}: ${s.count} ${Number(s.count) === 1 ? 'case' : 'cases'} shipped`,
      clientId: s.client_id,
    })),
  ]
}

module.exports = { buildNeedsYou }
