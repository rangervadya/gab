"""SQL expressions for confirmed mailing evidence (recipient alias r)."""
CONFIRMED_CRM = """
    r.sent_at IS NOT NULL AND (
        r.delivery_state = 'sent' OR
        (r.delivery_state IS NULL AND r.status IN ('sent', 'replied'))
    )
"""
# Never confuse the status of the legacy delivery workflow with response status.
CONFIRMED_AT = f"""
    COALESCE(CASE WHEN {CONFIRMED_CRM} THEN r.sent_at END,
             (SELECT min(s.received_at) FROM gab_crm_investor_mail s
              WHERE s.recipient_id=r.id AND s.direction='sent'))
"""
