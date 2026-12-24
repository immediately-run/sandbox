/** The host names an unattended run (ASYNC_EXECUTION_SPEC R-AX-41) in the query of its frame. A job
 *  can rewrite the query once it runs, so ask only before that. */
export const isUnattendedFrame = (): boolean =>
  typeof location !== 'undefined' && new URLSearchParams(location.search).has('unattended');
