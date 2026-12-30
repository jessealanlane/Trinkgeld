/* Test double for cloud.js. The harness must never talk to Supabase. */
(function () {
  window.cloud = {
    rawGet: function () { return null; },
    rawSet: function () {},
    getSession: async function () { return null; },
    getAllowedStoreIds: async function () { return []; },
    fetchWorkEntries: async function () { return { ok: false, entries: [] }; },
    fetchDeletedWorkEntryIds: async function () { return []; },
    fetchDayCalculation: async function () { return null; },
    classifyCloudFailure: function () { return 'auth'; },
    cloudFailureMessage: function () { return 'Harness ohne Cloud'; }
  };
})();
