"""Provider-independent parent view and the trusted amoCRM connector contract.

No network calls live here. The connector translates amoCRM fields into this
contract; payment success always comes from the existing server payment ledger.
"""
from __future__ import annotations

import hashlib
import json
import math
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any, Callable, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator


DUE_STATUSES = {"unpaid", "pending", "overdue", "failed", "waiting_confirmation"}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_datetime(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed
    except (ValueError, TypeError):
        return None


class ConnectorInvoice(BaseModel):
    model_config = ConfigDict(extra="forbid")
    external_id: str = Field(min_length=1, max_length=100)
    amount: Decimal = Field(gt=0, max_digits=10, decimal_places=2)
    currency: Literal["RUB"] = "RUB"
    due_date: date | None = None


class SubscriptionSync(BaseModel):
    model_config = ConfigDict(extra="forbid")
    event_id: str = Field(min_length=1, max_length=100)
    revision: int = Field(strict=True, ge=1)
    parent_id: str = Field(min_length=1, max_length=100)
    child_id: str = Field(min_length=1, max_length=100)
    contact_id: int = Field(strict=True, gt=0)
    lead_id: int = Field(strict=True, gt=0)
    subscription_id: str = Field(min_length=1, max_length=100)
    title: str = Field(min_length=1, max_length=150)
    status: Literal["active", "expired", "suspended", "pending"]
    lessons_mode: Literal["counted", "unlimited"]
    total_lessons: int | None = Field(default=None, strict=True, ge=1)
    remaining_lessons: int | None = Field(default=None, strict=True, ge=0)
    valid_from: date | None = None
    valid_until: date | None = None
    invoice: ConnectorInvoice | None = None

    @model_validator(mode="after")
    def validate_balance(self) -> "SubscriptionSync":
        if self.lessons_mode == "counted":
            if self.total_lessons is None or self.remaining_lessons is None:
                raise ValueError("Counted subscriptions require both lesson counts")
            if self.remaining_lessons > self.total_lessons:
                raise ValueError("Remaining lessons exceed total lessons")
        elif self.total_lessons is not None or self.remaining_lessons is not None:
            raise ValueError("Unlimited subscriptions must not contain lesson counts")
        if self.valid_from and self.valid_until and self.valid_until < self.valid_from:
            raise ValueError("Subscription date range is reversed")
        return self


def _subscription_status(status: str, expires_at: Any, remaining: int | None) -> str:
    expires = parse_datetime(expires_at)
    if status == "active" and expires and expires < datetime.now(timezone.utc):
        return "expired"
    if status == "active" and remaining == 0:
        return "exhausted"
    return status if status in {"active", "expired", "suspended", "pending", "cancelled"} else "pending"


def _local_subscription(store: dict, child: dict, client: dict | None) -> dict | None:
    client_id = str((client or {}).get("id") or "")
    matches = [
        s for s in store.get("subscriptions", [])
        if str(s.get("parent_id")) == str(child.get("parentUserId"))
        and ((client_id and str(s.get("client_id")) == client_id)
             or str(s.get("child_id") or "") == str(child.get("id")))
    ]
    if not matches:
        return None
    # Latest paid period wins; an old record still labelled "active" must not
    # replace the current balance, nor reset an exhausted balance to the plan size.
    now = datetime.now(timezone.utc)
    current = [s for s in matches if s.get("status") == "active"
               and (parse_datetime(s.get("starts_at")) or now) <= now
               and (parse_datetime(s.get("expires_at")) or now) >= now]
    sub = max(current or matches, key=lambda s: parse_datetime(s.get("starts_at") or s.get("createdAt"))
              or datetime.min.replace(tzinfo=timezone.utc))
    total = sub.get("total_lessons")
    unlimited = total is None
    total = max(int(total), 0) if not unlimited else None
    remaining = max(total - max(int(sub.get("used_lessons") or 0), 0), 0) if total is not None else None
    plans = {str(p.get("id")): p for p in store.get("subscriptionPlans", [])}
    title = str(plans.get(str(sub.get("subscription_plan_id")), {}).get("title") or
                (client or {}).get("subscriptionName") or "Абонемент")
    status = _subscription_status(str(sub.get("status") or "pending"), sub.get("expires_at"), remaining)
    starts = parse_datetime(sub.get("starts_at"))
    if status == "active" and starts and starts > datetime.now(timezone.utc):
        status = "pending"
    return {
        "id": str(sub.get("id")), "title": title, "status": status,
        "startsAt": sub.get("starts_at"), "expiresAt": sub.get("expires_at"),
        "unlimited": unlimited, "totalLessons": total, "remainingLessons": remaining,
    }


def _amocrm_subscription(child: dict) -> dict | None:
    snapshot = child.get("cabinetSubscription")
    if not isinstance(snapshot, dict):
        return None
    # An amoCRM end date is inclusive in the studio's Moscow time zone.
    end = snapshot.get("valid_until")
    expires = f"{end}T23:59:59+03:00" if end else None
    status = _subscription_status(snapshot["status"], expires, snapshot.get("remaining_lessons"))
    starts = parse_datetime(f"{snapshot['valid_from']}T00:00:00+03:00") if snapshot.get("valid_from") else None
    if status == "active" and starts and starts > datetime.now(timezone.utc):
        status = "pending"
    return {
        "id": snapshot["subscription_id"], "title": snapshot["title"],
        "status": status,
        "startsAt": snapshot.get("valid_from"), "expiresAt": expires,
        "unlimited": snapshot["lessons_mode"] == "unlimited",
        "totalLessons": snapshot.get("total_lessons"),
        "remainingLessons": snapshot.get("remaining_lessons"),
    }


def build_cabinet(
    store: dict, parent: dict, payment_rows: list[dict], *, source: str,
    checkout_available: bool,
) -> dict:
    parent_id = str(parent["id"])
    children = [c for c in store.get("children", []) if str(c.get("parentUserId")) == parent_id]
    clients = {str(c.get("childId")): c for c in store.get("clients", [])
               if str(c.get("parentUserId")) == parent_id}
    accounts = []
    for child in children:
        subscription = (_amocrm_subscription(child) if source == "amocrm"
                        else _local_subscription(store, child, clients.get(str(child.get("id")))))
        accounts.append({"id": str(child["id"]), "name": str(child.get("fullName") or "Ребёнок"),
                         "subscription": subscription})
    records = {str(p["id"]): p for p in store.get("paymentRecords", [])}
    client_children = {str(c.get("id")): str(c.get("childId") or "") for c in clients.values()}
    invoices = []
    seen = set()
    for p in payment_rows:
        payment_id = str(p.get("id") or "")
        if payment_id in seen or str(p.get("status")) not in DUE_STATUSES:
            continue
        seen.add(payment_id)
        amount = float(p.get("amount") or 0)
        if not math.isfinite(amount) or amount <= 0:
            continue
        raw = records.get(payment_id, {})
        child_id = str(raw.get("childId") or client_children.get(str(raw.get("clientId")), ""))
        invoices.append({
            "id": payment_id, "childId": child_id or None,
            "title": str(p.get("plan_title") or "Абонемент"), "amount": amount,
            "currency": "RUB", "status": str(p.get("status")),
            "dueAt": p.get("due_date"), "number": p.get("invoice_number"),
            "canPay": checkout_available and p.get("method") in
            {"online", "card", "payment_link", "sbp_online", "internet_acquiring", "acquiring"},
        })
    return {"version": 1, "updatedAt": now_iso(), "source": source,
            "children": accounts, "invoices": invoices, "checkoutAvailable": checkout_available}


def apply_subscription_sync(store: dict, payload: SubscriptionSync,
                            next_invoice_number: Callable[[dict], str]) -> dict:
    child = next((c for c in store.get("children", []) if str(c.get("id")) == payload.child_id
                  and str(c.get("parentUserId")) == payload.parent_id), None)
    parent = next((u for u in store.get("users", []) if str(u.get("id")) == payload.parent_id
                   and u.get("role") == "parent"), None)
    if child is None or parent is None:
        raise HTTPException(404, "Parent/child mapping not found")
    data = payload.model_dump(mode="json")
    fingerprint = hashlib.sha256(json.dumps({k: v for k, v in data.items() if k != "event_id"},
                                            sort_keys=True).encode()).hexdigest()
    previous = child.get("cabinetSubscription") or {}
    if previous:
        if previous.get("contact_id") != payload.contact_id or (
            previous.get("subscription_id") == payload.subscription_id and previous.get("lead_id") != payload.lead_id
        ):
            raise HTTPException(409, "amoCRM mapping cannot be changed by a sync event")
        if payload.revision < previous.get("revision", 0):
            return {"applied": False, "ignored": "stale_revision"}
        if payload.revision == previous.get("revision"):
            if fingerprint != previous.get("fingerprint"):
                raise HTTPException(409, "Conflicting payload for an existing revision")
            return {"applied": False, "idempotent": True}
    invoice_id = None
    if payload.invoice:
        invoice_id = _sync_invoice(store, parent, child, payload, next_invoice_number)
    child["cabinetSubscription"] = {**data, "fingerprint": fingerprint, "syncedAt": now_iso()}
    child["updatedAt"] = now_iso()
    return {"applied": True, "revision": payload.revision, "invoiceId": invoice_id}


def _sync_invoice(store: dict, parent: dict, child: dict, payload: SubscriptionSync,
                  next_invoice_number: Callable[[dict], str]) -> str:
    invoice = payload.invoice
    client = next((c for c in store.get("clients", []) if str(c.get("childId")) == payload.child_id
                   and str(c.get("parentUserId")) == payload.parent_id), None)
    if client is None:
        raise HTTPException(409, "Create the studio client before importing an invoice")
    existing = next((p for p in store.get("paymentRecords", [])
                     if p.get("amocrmInvoiceId") == invoice.external_id), None)
    if existing:
        if (str(existing.get("parentUserId")), str(existing.get("clientId")), Decimal(str(existing.get("amount")))) != (
                payload.parent_id, str(client["id"]), invoice.amount):
            raise HTTPException(409, "An imported invoice is immutable; use a new external_id")
        return str(existing["id"])
    payment_id = "amo-invoice-" + hashlib.sha256(invoice.external_id.encode()).hexdigest()[:24]
    now = now_iso()
    store.setdefault("paymentRecords", []).append({
        "id": payment_id, "parentUserId": payload.parent_id, "parentPhone": parent.get("phone"),
        "clientId": str(client["id"]), "childId": str(child["id"]),
        "subscriptionName": payload.title, "amount": float(invoice.amount), "currency": "RUB",
        "status": "unpaid", "paymentMethod": "online", "invoiceNumber": next_invoice_number(store),
        "dueDate": invoice.due_date.isoformat() if invoice.due_date else None,
        "createdAt": now, "updatedAt": now, "statusUpdatedAt": now,
        "amocrmInvoiceId": invoice.external_id, "amocrmContactId": payload.contact_id,
        "amocrmLeadId": payload.lead_id,
    })
    return payment_id


def payment_updates(store: dict, *, after: str = "", limit: int = 100) -> dict:
    """A pull feed of current ledger states, not a financial event journal.

    A connector upserts by eventId. The cursor is (UTC update time, payment ID),
    so records sharing a timestamp are not skipped across pages.
    """
    rows = []
    for p in store.get("paymentRecords", []):
        if p.get("status") not in {"paid", "failed", "cancelled", "refunded"}:
            continue
        # Invoice links are immutable. Never attach an old payment to the
        # child's newest deal merely because a renewal changed the current lead.
        contact = p.get("amocrmContactId")
        lead = p.get("amocrmLeadId")
        if not contact or not lead:
            continue
        updated = parse_datetime(p.get("statusUpdatedAt") or p.get("updatedAt") or p.get("createdAt"))
        if updated is None:
            continue
        key = updated.astimezone(timezone.utc).isoformat() + "|" + str(p["id"])
        if key <= after:
            continue
        event_id = hashlib.sha256((key + "|" + str(p["status"])).encode()).hexdigest()
        rows.append((key, {"eventId": event_id, "paymentId": str(p["id"]),
                           "contactId": contact, "leadId": lead, "status": p["status"],
                           "amount": float(p.get("amount") or 0), "currency": "RUB",
                           "updatedAt": updated.isoformat()}))
    rows.sort(key=lambda r: r[0])
    page = rows[:limit]
    return {"items": [r[1] for r in page], "nextCursor": page[-1][0] if page else after,
            "hasMore": len(rows) > limit}
