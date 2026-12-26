/**
 * local/gmail-forward-labelled.gs — Google Apps Script for your MAIN Gmail account.
 *
 * What it does: every run, it takes every thread you have labelled "Job Search"
 * that it has not handled yet, forwards it to the alerts mailbox, archives it
 * (removes it from the Inbox), and tags it with a marker label so it is sent once.
 *
 * Why Apps Script: Gmail filters only run on incoming mail, so they cannot react
 * to a label you apply by hand. A time-driven Apps Script runs inside your account
 * with your own Google authorization — no third-party token for your main inbox.
 *
 * Setup (2 minutes):
 *   1. Open https://script.google.com → New project → replace the default code with
 *      this file → set DEST below → Save (disk icon).
 *   2. Run the function "forwardJobSearch" once (▶ button) → review the permissions
 *      prompt → Advanced → "Go to <project> (unsafe)" → Allow.
 *   3. Triggers (clock icon, left sidebar) → "Add trigger":
 *        function: forwardJobSearch | event source: Time-driven
 *        type: Minutes timer | interval: Every 5 minutes → Save.
 *   4. In Gmail: if you have a filter that forwards LinkedIn alerts directly, remove
 *      the "Forward it to" action from it (keep "Apply label Job Search") — otherwise
 *      the same email will be forwarded twice (once by the filter, once by this script).
 *      Gmail will show the new label "JobSearchForwarded" on processed threads.
 */
const DEST = 'your.job.alerts@gmail.com';  // <- set to your dedicated alerts mailbox
const SRC_LABEL = 'Job Search';          // the label you apply by hand
const DONE_LABEL = 'JobSearchForwarded'; // marker label, created on first run

function forwardJobSearch() {
  const src = GmailApp.getUserLabelByName(SRC_LABEL);
  if (!src) return;
  const done = GmailApp.getUserLabelByName(DONE_LABEL) || GmailApp.createLabel(DONE_LABEL);

  const threads = src.getThreads(0, 50); // most recent 50 threads with the label
  for (let i = 0; i < threads.length; i++) {
    const thread = threads[i];
    const labels = thread.getLabels();
    let handled = false;
    for (let j = 0; j < labels.length; j++) {
      if (labels[j].getName() === DONE_LABEL) { handled = true; break; }
    }
    if (handled) continue;

    const msgs = thread.getMessages();
    const m = msgs[msgs.length - 1]; // latest message in the thread
    const body =
      'Original-From: ' + m.getFrom() + '\n' +
      'Original-Subject: ' + m.getSubject() + '\n' +
      'Original-Date: ' + m.getDate() + '\n\n' +
      m.getPlainBody();

    GmailApp.sendEmail(DEST, 'Fwd: ' + m.getSubject(), body, {
      htmlBody: m.getBody(),
      attachments: m.getAttachments(),
    });

    thread.addLabel(done);         // mark first so a re-run never double-sends
    if (thread.isInInbox()) thread.moveToArchive(); // "leave the inbox"
  }
}
