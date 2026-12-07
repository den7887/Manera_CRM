from __future__ import annotations

import json
import io
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

import main


PIN = "406827"
CONNECTOR = {"Authorization": "Bearer " + "test-connector-" * 4}


@pytest.fixture
def store_file(tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "")
    monkeypatch.setenv("TEST_MODE", "true")
    monkeypatch.setenv("PARENT_CABINET_SOURCE", "local")
    monkeypatch.setenv("AMOCRM_CONNECTOR_TOKEN", "test-connector-" * 4)
    monkeypatch.setenv("PAYMENT_PROVIDER", "selfwork")
    monkeypatch.setenv("SELFWORK_API_KEY", "test-key")
    monkeypatch.setenv("SELFWORK_MERCHANT_ID", "test-merchant")
    monkeypatch.setenv("FRONTEND_BASE_URL", "http://localhost:3000")
    monkeypatch.setenv("PAYMENT_PROVIDER_WEBHOOK_SECRET", "test-provider-secret")
    target = tmp_path / "store.json"
    monkeypatch.setattr(main, "DATA_FILE", target)
    now = main._utc_now_iso()
    store = main._default_store()
    for i in [1, 2]:
        store["users"].append({"id": f"p{i}", "name": f"Parent {i}", "phone": f"+7999000111{i}",
            "role": "parent", "access_level": "full", "account_status": "active",
            "portal_status": "activated", "updated_at": now})
        store["userPinAuth"].append({"id": f"pin{i}", "parentUserId": f"p{i}",
            "pinHash": main._hash_secret_pin(PIN), "isDisabled": False, "failedAttempts": 0})
    store["children"] = [{"id": "child1", "parentUserId": "p1", "fullName": "Child One", "groupId": None}]
    store["clients"] = [{"id": "client1", "parentUserId": "p1", "childId": "child1",
        "subscriptionName": "Хобби", "paymentStatus": "paid", "subscriptionAmount": 5000}]
    store["subscriptions"] = [{"id": "sub1", "parent_id": "p1", "client_id": "client1",
        "status": "active", "total_lessons": 8, "used_lessons": 5,
        "starts_at": now, "expires_at": (datetime.now(timezone.utc) + timedelta(days=20)).isoformat()}]
    store["paymentRecords"] = [{"id": "invoice1", "parentUserId": "p1", "clientId": "client1",
        "subscriptionName": "Хобби", "amount": 5000, "status": "unpaid", "paymentMethod": "online",
        "createdAt": now, "updatedAt": now}]
    target.write_text(json.dumps(store), encoding="utf-8")
    main.ACTIVE_TOKENS.clear()
    return target


def authenticated(phone="+79990001111"):
    http = TestClient(main.app)
    http.get("/api/auth/csrf")
    headers = {"X-CSRF-Token": http.cookies.get(main.CSRF_COOKIE_NAME)}
    response = http.post("/api/auth/login-pin", json={"phone": phone, "pin": PIN}, headers=headers)
    assert response.status_code == 200, response.text
    return http, {"X-CSRF-Token": http.cookies.get(main.CSRF_COOKIE_NAME)}


def change_store(path, mutation):
    store = json.loads(path.read_text(encoding="utf-8"))
    mutation(store)
    path.write_text(json.dumps(store), encoding="utf-8")


def sync_payload(**overrides):
    return {"event_id": "event1", "revision": 1, "parent_id": "p1", "child_id": "child1",
        "contact_id": 101, "lead_id": 201, "subscription_id": "amo-sub1", "title": "Хобби из amoCRM",
        "status": "active", "lessons_mode": "counted", "total_lessons": 8, "remaining_lessons": 6,
        "valid_from": "2026-01-01", "valid_until": "2099-12-31", **overrides}


def test_cabinet_is_private_and_contains_only_own_accounts(store_file):
    assert TestClient(main.app).get("/api/parent/cabinet").status_code == 401
    first, _ = authenticated()
    response = first.get("/api/parent/cabinet")
    assert response.status_code == 200
    assert "no-store" in response.headers["cache-control"]
    data = response.json()
    assert data["children"][0]["subscription"]["remainingLessons"] == 3
    assert data["invoices"][0]["canPay"] is True
    assert "pinHash" not in response.text and "parentPhone" not in response.text
    second, _ = authenticated("+79990001112")
    assert second.get("/api/parent/cabinet").json()["children"] == []
    assert second.get("/api/parent/cabinet").json()["invoices"] == []


@pytest.mark.parametrize("used,expected", [(8, 0), (12, 0), (0, 8)])
def test_real_zero_balance_is_never_replenished(store_file, used, expected):
    change_store(store_file, lambda s: s["subscriptions"][0].update(used_lessons=used))
    http, _ = authenticated()
    sub = http.get("/api/parent/cabinet").json()["children"][0]["subscription"]
    assert sub["remainingLessons"] == expected
    assert sub["status"] == ("exhausted" if expected == 0 else "active")


def test_unlimited_is_distinct_from_missing_or_expired_subscription(store_file):
    http, _ = authenticated()
    change_store(store_file, lambda s: s["subscriptions"][0].update(total_lessons=None))
    sub = http.get("/api/parent/cabinet").json()["children"][0]["subscription"]
    assert sub["unlimited"] is True and sub["remainingLessons"] is None
    change_store(store_file, lambda s: s["subscriptions"][0].update(expires_at="2020-01-01T00:00:00Z"))
    assert http.get("/api/parent/cabinet").json()["children"][0]["subscription"]["status"] == "expired"
    change_store(store_file, lambda s: s.update(subscriptions=[]))
    assert http.get("/api/parent/cabinet").json()["children"][0]["subscription"] is None


def test_unconfigured_acquiring_disables_payment_without_losing_invoice(store_file, monkeypatch):
    monkeypatch.setenv("SELFWORK_API_KEY", "")
    http, _ = authenticated()
    data = http.get("/api/parent/cabinet").json()
    assert data["checkoutAvailable"] is False
    assert len(data["invoices"]) == 1 and data["invoices"][0]["canPay"] is False


def test_unauthenticated_phone_cannot_replace_parent_pin(store_file):
    guest = TestClient(main.app)
    before = json.loads(store_file.read_text(encoding="utf-8"))["userPinAuth"]
    assert guest.post("/api/auth/start-pin-activation", json={"phone": "+79990001111"}).status_code == 401
    http, headers = authenticated()
    assert http.post("/api/auth/start-pin-activation", json={"phone": "+79990001112"}, headers=headers).status_code == 403
    after = json.loads(store_file.read_text(encoding="utf-8"))
    assert [p["pinHash"] for p in after["userPinAuth"]] == [p["pinHash"] for p in before]
    assert after["activationTokens"] == []


def test_amo_sync_requires_server_credentials(store_file, monkeypatch):
    guest = TestClient(main.app)
    assert guest.post("/api/integrations/amocrm/subscription", json=sync_payload()).status_code == 401
    monkeypatch.setenv("AMOCRM_CONNECTOR_TOKEN", "")
    assert guest.post("/api/integrations/amocrm/subscription", json=sync_payload(), headers=CONNECTOR).status_code == 503


def test_amo_revision_idempotency_order_and_source_switch(store_file, monkeypatch):
    connector = TestClient(main.app)
    endpoint = "/api/integrations/amocrm/subscription"
    payload = sync_payload()
    assert connector.post(endpoint, json=payload, headers=CONNECTOR).json()["applied"] is True
    assert connector.post(endpoint, json=payload, headers=CONNECTOR).json()["idempotent"] is True
    assert connector.post(endpoint, json=sync_payload(revision=2, remaining_lessons=0), headers=CONNECTOR).status_code == 200
    assert connector.post(endpoint, json=payload, headers=CONNECTOR).json()["ignored"] == "stale_revision"
    assert connector.post(endpoint, json=sync_payload(revision=2, remaining_lessons=4), headers=CONNECTOR).status_code == 409
    monkeypatch.setenv("PARENT_CABINET_SOURCE", "amocrm")
    http, _ = authenticated()
    sub = http.get("/api/parent/cabinet").json()["children"][0]["subscription"]
    assert sub["title"] == payload["title"] and sub["remainingLessons"] == 0
    assert sub["status"] == "exhausted"


@pytest.mark.parametrize("changes", [
    {"remaining_lessons": 9}, {"remaining_lessons": -1}, {"remaining_lessons": 1.5},
    {"lessons_mode": "unlimited"}, {"valid_until": "2020-01-01"},
])
def test_amo_rejects_invalid_balances_and_dates(store_file, changes):
    response = TestClient(main.app).post("/api/integrations/amocrm/subscription",
                                       json=sync_payload(**changes), headers=CONNECTOR)
    assert response.status_code == 422


def test_amo_cannot_reassign_a_child_or_external_mapping(store_file):
    http = TestClient(main.app)
    endpoint = "/api/integrations/amocrm/subscription"
    assert http.post(endpoint, json=sync_payload(parent_id="p2"), headers=CONNECTOR).status_code == 404
    assert http.post(endpoint, json=sync_payload(), headers=CONNECTOR).status_code == 200
    assert http.post(endpoint, json=sync_payload(revision=2, contact_id=999), headers=CONNECTOR).status_code == 409


def test_amo_source_never_falls_back_to_an_unrelated_local_balance(store_file, monkeypatch):
    monkeypatch.setenv("PARENT_CABINET_SOURCE", "amocrm")
    http, _ = authenticated()
    assert http.get("/api/parent/cabinet").json()["children"][0]["subscription"] is None


def test_imported_invoice_is_immutable_and_does_not_confirm_itself(store_file):
    connector = TestClient(main.app)
    endpoint = "/api/integrations/amocrm/subscription"
    payload = sync_payload(invoice={"external_id": "amo-invoice1", "amount": "5000.00"})
    result = connector.post(endpoint, json=payload, headers=CONNECTOR)
    assert result.status_code == 200, result.text
    invoice_id = result.json()["invoiceId"]
    payload.update(revision=2)
    assert connector.post(endpoint, json=payload, headers=CONNECTOR).json()["invoiceId"] == invoice_id
    store = json.loads(store_file.read_text(encoding="utf-8"))
    imported = [p for p in store["paymentRecords"] if p.get("amocrmInvoiceId")]
    assert len(imported) == 1 and imported[0]["status"] == "unpaid"
    payload.update(revision=3, invoice={"external_id": "amo-invoice1", "amount": "6000.00"})
    assert connector.post(endpoint, json=payload, headers=CONNECTOR).status_code == 409


def test_paid_or_foreign_invoice_cannot_start_checkout(store_file, monkeypatch):
    http, headers = authenticated()
    change_store(store_file, lambda s: s["paymentRecords"][0].update(status="paid", paidAt=main._utc_now_iso()))
    def forbidden(*args, **kwargs):
        pytest.fail("Provider must not be called for a paid or foreign invoice")
    monkeypatch.setattr(main, "_create_provider_payment_for_payment", forbidden)
    payload = {"payment_id": "invoice1", "success_url": "http://localhost:3000/?payment=success",
               "fail_url": "http://localhost:3000/?payment=fail"}
    assert http.post("/api/payments/provider/create", json=payload, headers=headers).status_code == 409
    second, other_headers = authenticated("+79990001112")
    assert second.post("/api/payments/provider/create", json=payload, headers=other_headers).status_code == 404


def test_generic_gateway_return_is_not_proof_of_payment(store_file, monkeypatch):
    monkeypatch.setenv("PAYMENT_PROVIDER", "bank_adapter")
    http, headers = authenticated()
    response = http.post("/api/payments/provider/status-sync?payment=success",
                         json={"payment_id": "invoice1", "status": "paid"}, headers=headers)
    assert response.status_code == 200
    assert response.json()["payment_status"] == "unpaid" and response.json()["synced"] is False


def test_payment_feed_requires_auth_and_pages_equal_timestamps(store_file):
    now = main._utc_now_iso()
    def add_payments(store):
        for i in [1, 2]:
            store["paymentRecords"].append({"id": f"paid{i}", "parentUserId": "p1", "clientId": "client1",
                "status": "paid", "amount": 100, "amocrmContactId": 101, "amocrmLeadId": 201,
                "createdAt": now, "statusUpdatedAt": now})
    change_store(store_file, add_payments)
    http = TestClient(main.app)
    assert http.get("/api/integrations/amocrm/payment-updates").status_code == 401
    first = http.get("/api/integrations/amocrm/payment-updates?limit=1", headers=CONNECTOR).json()
    second = http.get("/api/integrations/amocrm/payment-updates", params={"limit": 1, "after": first["nextCursor"]}, headers=CONNECTOR).json()
    assert first["hasMore"] is True and second["hasMore"] is False
    assert first["items"][0]["paymentId"] != second["items"][0]["paymentId"]
    assert "phone" not in json.dumps(first).lower()


def test_bank_adapter_receives_server_amount_and_stable_idempotency_key(store_file, monkeypatch):
    monkeypatch.setenv("PAYMENT_PROVIDER", "bank_adapter")
    monkeypatch.setenv("PAYMENT_PROVIDER_URL", "https://adapter.example/create")
    captured = []
    def adapter(request, timeout):
        captured.append(json.loads(request.data))
        return io.BytesIO(json.dumps({"payment_url": "https://bank.example/pay/1", "id": "bank-transaction"}).encode())
    monkeypatch.setattr(main, "urlopen", adapter)
    http, headers = authenticated()
    payload = {"payment_id": "invoice1", "amount": 1,
               "success_url": "http://localhost:3000/?payment=success", "fail_url": "http://localhost:3000/?payment=fail"}
    for _ in range(2):
        response = http.post("/api/payments/provider/create", json=payload, headers=headers)
        assert response.status_code == 200, response.text
    assert captured[0]["amount"] == "5000.00" and captured[0]["currency"] == "RUB"
    assert captured[0]["idempotency_key"] == captured[1]["idempotency_key"] == "invoice1"
    saved = json.loads(store_file.read_text(encoding="utf-8"))["paymentRecords"][0]
    assert saved["status"] == "unpaid" and saved["providerPaymentId"] == "bank-transaction"


def test_bank_result_requires_authenticated_callback_and_is_idempotent(store_file, monkeypatch):
    monkeypatch.setenv("PAYMENT_PROVIDER", "bank_adapter")
    payload = {"payment_id": "invoice1", "status": "paid", "provider_payment_id": "bank-1"}
    guest = TestClient(main.app)
    assert guest.post("/api/payments/provider/webhook", json=payload).status_code == 401
    for _ in range(2):
        response = guest.post("/api/payments/provider/webhook", json=payload,
                              headers={"X-Webhook-Secret": "test-provider-secret"})
        assert response.status_code == 200, response.text
    saved = json.loads(store_file.read_text(encoding="utf-8"))
    assert saved["paymentRecords"][0]["status"] == "paid"
    assert len([s for s in saved["subscriptions"] if s.get("payment_id") == "invoice1"]) == 1
    parent, headers = authenticated()
    confirmed = parent.post("/api/payments/provider/status-sync", json={"payment_id": "invoice1"}, headers=headers)
    assert confirmed.json()["payment_status"] == "paid" and confirmed.json()["synced"] is True


def test_renewal_can_use_a_new_deal_without_relinking_historical_payments(store_file):
    connector = TestClient(main.app)
    endpoint = "/api/integrations/amocrm/subscription"
    original = sync_payload(invoice={"external_id": "initial-invoice", "amount": "5000.00"})
    first = connector.post(endpoint, json=original, headers=CONNECTOR).json()
    change_store(store_file, lambda s: next(p for p in s["paymentRecords"] if p["id"] == first["invoiceId"]).update(
        status="paid", statusUpdatedAt=main._utc_now_iso()))
    renewed = sync_payload(revision=2, lead_id=202, subscription_id="next-subscription")
    assert connector.post(endpoint, json=renewed, headers=CONNECTOR).status_code == 200
    feed = connector.get("/api/integrations/amocrm/payment-updates", headers=CONNECTOR).json()
    assert len(feed["items"]) == 1 and feed["items"][0]["leadId"] == 201


@pytest.mark.parametrize("body", [b'not-json', b'{"payment_url":"javascript:alert(1)"}', b'{"payment_url":"http://bank.example/pay"}'])
def test_bank_adapter_malformed_or_unsafe_response_is_rejected(store_file, monkeypatch, body):
    monkeypatch.setenv("PAYMENT_PROVIDER", "bank_adapter")
    monkeypatch.setenv("PAYMENT_PROVIDER_URL", "https://adapter.example/create")
    monkeypatch.setattr(main, "urlopen", lambda *a, **k: io.BytesIO(body))
    http, headers = authenticated()
    result = http.post("/api/payments/provider/create", json={"payment_id": "invoice1",
        "success_url": "http://localhost:3000/?payment=success", "fail_url": "http://localhost:3000/?payment=fail"}, headers=headers)
    assert result.status_code == 502
    assert json.loads(store_file.read_text(encoding="utf-8"))["paymentRecords"][0]["status"] == "unpaid"


def test_retry_does_not_report_previous_failure_as_the_new_payment_result(store_file, monkeypatch):
    monkeypatch.setenv("PAYMENT_PROVIDER", "bank_adapter")
    monkeypatch.setenv("PAYMENT_PROVIDER_URL", "https://adapter.example/create")
    monkeypatch.setattr(main, "urlopen", lambda *a, **k: io.BytesIO(b'{"payment_url":"https://bank.example/retry","id":"attempt"}'))
    change_store(store_file, lambda s: s["paymentRecords"][0].update(status="failed"))
    http, headers = authenticated()
    response = http.post("/api/payments/provider/create", json={"payment_id": "invoice1",
        "success_url": "http://localhost:3000/?payment=success", "fail_url": "http://localhost:3000/?payment=fail"}, headers=headers)
    assert response.status_code == 200
    status = http.post("/api/payments/provider/status-sync", json={"payment_id": "invoice1"}, headers=headers).json()
    assert status["payment_status"] == "pending" and status["synced"] is False
