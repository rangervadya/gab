"""Parse RFC 5322 messages and match them against existing mailing recipients."""
import re
from email import policy
from email.parser import BytesParser
from email.utils import getaddresses
from html.parser import HTMLParser

MESSAGE_ID = re.compile(r'<([^<>\s]+)>')
SUBJECT_PREFIX = re.compile(r'^(?:re|fw|fwd|ответ|пересылка)\s*:\s*', re.I)


class PlainHTML(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
        self.hidden = None

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self.hidden = tag
        if tag in ('br', 'p', 'div', 'li', 'tr'):
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag == self.hidden:
            self.hidden = None
        if tag in ('p', 'div', 'li', 'tr'):
            self.parts.append('\n')

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def html_text(value):
    parser = PlainHTML()
    parser.feed(value)
    return ''.join(parser.parts)


def ids(value):
    return list(dict.fromkeys(MESSAGE_ID.findall(value or '')))


def normalized(value):
    return ' '.join((value or '').split()).casefold()


def thread_subject(value):
    value = normalized(value)
    while match := SUBJECT_PREFIX.match(value):
        value = value[match.end():]
    return value


def parse_message(source):
    message = BytesParser(policy=policy.default).parsebytes(source)
    body = message.get_body(preferencelist=('plain', 'html'))
    text = body.get_content() if body else ''
    if body and body.get_content_type() == 'text/html':
        text = html_text(text)

    def addresses(*headers):
        values = [str(value) for header in headers for value in message.get_all(header, [])]
        return sorted({address.strip().lower() for _, address in getaddresses(values) if '@' in address})

    return {
        'message_id': next(iter(ids(str(message.get('Message-ID', '')))), None),
        'in_reply_to': ids(str(message.get('In-Reply-To', ''))),
        'references_ids': ids(str(message.get('References', ''))),
        'sender': addresses('From'),
        'recipients': addresses('To'),
        'cc': addresses('Cc'),
        'bcc': addresses('Bcc'),
        'subject': str(message.get('Subject', '')),
        'body_text': text,
        'automatic': str(message.get('Auto-Submitted', 'no')).lower() != 'no',
    }


def match_message(mail, recipients, sent_index):
    def result(rows, method):
        candidates = sorted(set(rows))
        if len(candidates) == 1:
            return candidates[0], method, candidates
        return None, 'ambiguous' if candidates else 'unmatched', candidates

    if mail['direction'] == 'sent':
        destinations = set(mail['recipients'] + mail.get('cc', []) + mail.get('bcc', []))
        candidates = [r for r in recipients if r['email'] in destinations]
        exact = sent_index.get(mail['message_id'], set())
        if exact:
            return result((r['id'] for r in candidates if r['id'] in exact), 'sent_message_id')
        text = normalized(mail['body_text'])
        subject = normalized(mail['subject'])
        same_subject = [r for r in candidates if subject and normalized(r['subject']) == subject]
        confirmed = [
            r['id'] for r in same_subject
            if not r['test_used'] and len(text) >= 30 and (
                text == normalized(r['body_text']) or text == normalized(html_text(r.get('body_html') or ''))
            )
        ]
        if confirmed:
            return result(confirmed, 'sent_campaign')
        plausible = sorted({r['id'] for r in same_subject if not r['test_used']})
        return (None, 'ambiguous', plausible) if plausible else (None, 'unmatched', [])

    for key, method in (('in_reply_to', 'in_reply_to'), ('references_ids', 'references')):
        linked = {rid for mid in mail[key] for rid in sent_index.get(mid, ())}
        if linked:
            senders = set(mail['sender'])
            owners = {r['id'] for r in recipients if r['email'] in senders}
            # A referenced message can be forwarded. Conflicting known identities need review.
            if owners and owners.isdisjoint(linked):
                return result(linked | owners, method)
            return result(linked, method)

    candidates = [r for r in recipients if r['email'] in mail['sender']]
    if len(candidates) > 1 and len({r['email'] for r in candidates}) == 1:
        subject = thread_subject(mail['subject'])
        campaigns = [r for r in candidates if subject and thread_subject(r['subject']) == subject]
        if campaigns:
            return result((r['id'] for r in campaigns), 'email_and_subject')
    return result((r['id'] for r in candidates), 'sender_email')
