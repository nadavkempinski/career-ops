#!/usr/bin/env python3
"""local/gmail-imap-fetch.py — read-only IMAP fetch helper for local/gmail-alerts.mjs

Connects to imap.gmail.com over TLS with a Gmail app password, opens ONE mailbox
(a Gmail label) READ-ONLY, and prints a JSON array of messages newer than N days:

  [{ "id": "imap-<uid>", "from": "...", "subject": "...", "date": "...",
     "text": "<plain-text body>", "raw_b64": "<base64url of the raw RFC822 message>" }]

Uses BODY.PEEK[] so messages are NOT marked as read, and SELECT ... (READ-ONLY)
so nothing is modified. Standard library only (imaplib, email).
"""

import argparse
import base64
import email
import imaplib
import json
import os
import sys
from datetime import date, timedelta
from email import policy

MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']


def imap_quote(name: str) -> str:
    # Gmail IMAP exposes labels as mailbox names; names with spaces need quoting.
    if name.upper() == 'INBOX':
        return 'INBOX'
    return '"' + name.replace('\\', '\\\\').replace('"', '\\"') + '"'


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--user', default=os.environ.get('GMAIL_IMAP_USER', ''))
    ap.add_argument('--password', default=os.environ.get('GMAIL_IMAP_APP_PASSWORD', ''))
    ap.add_argument('--mailbox', default='Job Search')
    ap.add_argument('--days', type=int, default=14)
    ap.add_argument('--list', action='store_true', help='list mailboxes and exit')
    args = ap.parse_args()

    try:
        imap = imaplib.IMAP4_SSL('imap.gmail.com', 993, timeout=30)
    except Exception as e:  # noqa: BLE001
        print(f'imap connect failed: {e}', file=sys.stderr)
        return 1
    try:
        imap.login(args.user, args.password)
    except imaplib.IMAP4.error as e:
        print(f'imap login failed: {e}', file=sys.stderr)
        return 2

    try:
        if args.list:
            typ, data = imap.list()
            names = []
            for row in data or []:
                if row is None:
                    continue
                try:
                    names.append(row.decode('utf-8', 'replace'))
                except Exception:  # noqa: BLE001
                    names.append(str(row))
            print(json.dumps({'mailboxes': names}, ensure_ascii=False))
            return 0

        typ, data = imap.select(imap_quote(args.mailbox), readonly=True)
        if typ != 'OK':
            print(f'cannot select mailbox {args.mailbox!r}: {data}', file=sys.stderr)
            return 3

        since = date.today() - timedelta(days=args.days)
        since_str = f'{since.day:02d}-{MONTHS[since.month - 1]}-{since.year}'
        typ, data = imap.uid('SEARCH', None, 'SINCE', since_str)
        if typ != 'OK':
            print(f'imap search failed: {data}', file=sys.stderr)
            return 4
        uids = [u.decode() for u in (data[0] or b'').split() if u]

        out = []
        for uid in uids:
            typ, msg_data = imap.uid('FETCH', uid, '(BODY.PEEK[])')
            if typ != 'OK' or not msg_data:
                continue
            raw = None
            for part in msg_data:
                if isinstance(part, tuple) and len(part) >= 2 and isinstance(part[1], (bytes, bytearray)):
                    raw = bytes(part[1])
                    break
            if raw is None:
                continue
            msg = email.message_from_bytes(raw, policy=policy.default)
            # plain text: first text/plain part; fall back to html
            text = ''
            html = ''
            if msg.is_multipart():
                for part in msg.walk():
                    ctype = part.get_content_type()
                    if ctype == 'text/plain' and not text:
                        try:
                            text = part.get_content()
                        except Exception:  # noqa: BLE001
                            text = ''
                    elif ctype == 'text/html' and not html:
                        try:
                            html = part.get_content()
                        except Exception:  # noqa: BLE001
                            html = ''
            else:
                try:
                    content = msg.get_content()
                except Exception:  # noqa: BLE001
                    content = ''
                if msg.get_content_type() == 'text/html':
                    html = content
                else:
                    text = content
            out.append({
                'id': f'imap-{uid}',
                'uid': uid,
                'from': msg.get('From', ''),
                'subject': msg.get('Subject', ''),
                'date': msg.get('Date', ''),
                'message_id': msg.get('Message-ID', ''),
                'text': text,
                'html': html,
                'raw_b64': base64.urlsafe_b64encode(raw).decode('ascii'),
            })
        print(json.dumps({'mailbox': args.mailbox, 'count': len(out), 'messages': out}, ensure_ascii=False))
        return 0
    finally:
        try:
            imap.logout()
        except Exception:  # noqa: BLE001
            pass


if __name__ == '__main__':
    sys.exit(main())
