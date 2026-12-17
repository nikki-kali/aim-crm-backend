// 'staff' and 'sales_rep' both get the same own-records-only data scoping;
// they differ only in whether they receive per-lead notifications (see
// services/automations.js and services/workflowEngine.js).
const SCOPED_ROLES = ['staff', 'sales_rep']

function isScopedRole(role) {
  return SCOPED_ROLES.includes(role)
}

// Reps who work from another rep's leads instead of their own. Usher Klein
// and Yoel Klein (father and son) share the same leads (the owner,
// 2026-12-18), so Usher sees, adds and updates Yoel's leads and doctors, and
// Usher's new leads get Yoel's account numbers (KH3). Notes and status
// changes still record who made them. Keyed by user id: Usher -> Yoel.
const SHARES_LEADS_OF = {
  '3890f34f-d75b-46bc-9c58-e4a1ba7b1a8d': 'c8bcf9be-2ebf-4d32-8233-2fb990a912b1',
}

// The user whose leads a signed-in user works on: their own, or the rep
// whose leads they share.
function leadOwnerId(user) {
  if (!user) return null
  return SHARES_LEADS_OF[user.id] || user.id
}

module.exports = { SCOPED_ROLES, isScopedRole, SHARES_LEADS_OF, leadOwnerId }
