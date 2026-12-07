import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, CreditCard, LogOut, RefreshCw } from 'lucide-react';
import { User } from '../../types';
import { CabinetSubscription, ParentCabinetData, syncProviderPaymentStatus } from '../../lib/backendApi';
import './parent-cabinet.css';

interface ParentDashboardProps {
  user: User;
  data: ParentCabinetData | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => Promise<void>;
  onLogout: () => void;
  onPayOnline: (paymentId: string) => Promise<void>;
}

const statusLabels: Record<CabinetSubscription['status'], string> = {
  active: 'Активен', expired: 'Срок завершён', exhausted: 'Занятия закончились',
  suspended: 'Приостановлен', pending: 'Ожидает активации', cancelled: 'Завершён',
};

function formatDate(value: string | null) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow',
  });
}

const money = (amount: number) => new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', maximumFractionDigits: 2,
}).format(amount);

type PaymentNotice = 'checking' | 'pending' | 'paid' | 'failed' | 'error' | null;

export function ParentDashboard({ user, data, loading, error, onRefresh, onLogout, onPayOnline }: ParentDashboardProps) {
  const [selectedChildId, setSelectedChildId] = useState('');
  const [payingId, setPayingId] = useState<string | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  const [notice, setNotice] = useState<PaymentNotice>(null);
  const [paymentCheck, setPaymentCheck] = useState(0);
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;

  useEffect(() => {
    const paymentId = window.localStorage.getItem('manera_pending_provider_payment_id');
    if (!paymentId) return;
    const pendingParent = window.localStorage.getItem('manera_pending_provider_parent_id');
    if (pendingParent && pendingParent !== user.id) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    const check = async () => {
      setNotice('checking');
      try {
        const result = await syncProviderPaymentStatus({ payment_id: paymentId });
        if (!active) return;
        const state = result.payment_status || result.provider_status;
        const settled = result.synced && ['paid', 'succeeded', 'failed', 'canceled', 'cancelled'].includes(state);
        if (settled) {
          setNotice(['paid', 'succeeded'].includes(state) ? 'paid' : 'failed');
          window.localStorage.removeItem('manera_pending_provider_payment_id');
          window.localStorage.removeItem('manera_pending_provider_parent_id');
          const url = new URL(window.location.href);
          url.searchParams.delete('payment');
          window.history.replaceState(null, '', url.toString());
          await refreshRef.current();
        } else {
          setNotice('pending');
          if (++attempts < 4) timer = setTimeout(check, 5000);
        }
      } catch {
        if (active) setNotice('error');
      }
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [user.id, paymentCheck]);

  const children = data?.children || [];
  const child = children.find((item) => item.id === selectedChildId) || children[0];
  const subscription = child?.subscription;
  const invoices = (data?.invoices || []).filter((invoice) => !child || !invoice.childId || invoice.childId === child.id);
  const totalDue = invoices.reduce((sum, invoice) => sum + invoice.amount, 0);
  const expiry = formatDate(subscription?.expiresAt || null);
  const start = formatDate(subscription?.startsAt || null);

  const pay = async (id: string) => {
    if (payingId || error) return;
    setPayingId(id);
    setPayError(null);
    try { await onPayOnline(id); }
    catch { setPayError('Не удалось открыть оплату. Повторите попытку или свяжитесь со студией.'); }
    finally { setPayingId(null); }
  };

  return (
    <div className="parent-cabinet">
      <a className="pc-skip" href="#parent-subscription">К абонементу</a>
      <header className="pc-header">
        <a className="pc-brand" href="/" aria-label="Манера — главная страница">
          <img src="/manera-favicon.png" width="36" height="36" alt="" />
          <span>МАНЕРА</span>
        </a>
        <button className="pc-text-button" onClick={onLogout}><LogOut size={16} aria-hidden="true" />Выйти</button>
      </header>

      <main id="parent-subscription" className="pc-main" tabIndex={-1} aria-busy={loading}>
        <div className="pc-title-row">
          <div><h1>Мой абонемент</h1><p>Занятия и оплата — всё в одном месте.</p></div>
          <button className="pc-refresh" onClick={() => void onRefresh()} disabled={loading} aria-label="Обновить абонемент и оплату">
            <RefreshCw size={18} aria-hidden="true" className={loading ? 'pc-refreshing' : ''} />
          </button>
        </div>

        {error && <div className="pc-alert" role="alert">
          <p>{error}</p>{data && <p>Показаны последние загруженные данные. Оплата временно недоступна.</p>}
          <button className="pc-text-button" disabled={loading} onClick={() => void onRefresh()}>Повторить загрузку</button>
          {error.includes('Сессия истекла') && <a className="pc-text-button" href="/login">Войти снова</a>}
        </div>}

        {!data && !error && <div className="pc-loading" role="status">Загружаем ваш абонемент…</div>}

        {data && <>
          {children.length > 1 && <div className="pc-child-picker">
            <label htmlFor="pc-child">Абонемент ребёнка</label>
            <select id="pc-child" value={child?.id || ''} onChange={(event) => setSelectedChildId(event.target.value)}>
              {children.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>}

          <section className="pc-pass" aria-labelledby="pc-plan-title">
            <div className="pc-pass-details">
              <div className="pc-pass-top">
                <p className="pc-child-name">{child?.name || 'Ваш абонемент'}</p>
                {subscription && <span className={`pc-status pc-status-${subscription.status}`}>
                  {subscription.status === 'active' && <Check size={13} aria-hidden="true" />}{statusLabels[subscription.status]}
                </span>}
              </div>
              <h2 id="pc-plan-title">{subscription?.title || 'Абонемент пока не назначен'}</h2>
              <p className="pc-period">{subscription
                ? (expiry ? `${subscription.status === 'expired' ? 'Завершился' : 'Действует до'} ${expiry}` : 'Срок уточняется в студии')
                : 'Данные появятся после оформления абонемента в студии.'}</p>
              {start && <p className="pc-start">Начало занятий — {start}</p>}
            </div>
            <div className="pc-balance" aria-label={subscription?.unlimited ? 'Абонемент без ограничения количества занятий' : 'Остаток занятий'}>
              <span className={subscription?.unlimited ? 'pc-unlimited' : 'pc-count'}>
                {subscription ? (subscription.unlimited ? 'Безлимит' : subscription.remainingLessons ?? '—') : '—'}
              </span>
              <p>{subscription ? (subscription.unlimited ? 'занятия по вашему тарифу' : `занятий осталось${subscription.totalLessons != null ? ` из ${subscription.totalLessons}` : ''}`) : 'остаток занятий пока недоступен'}</p>
            </div>
          </section>

          <section className="pc-billing" aria-labelledby="pc-payment-title">
            <div className="pc-billing-title"><h2 id="pc-payment-title">Оплата</h2><CreditCard size={22} aria-hidden="true" /></div>
            {notice && <div className={`pc-payment-notice ${notice === 'paid' ? 'pc-paid' : ''}`} role="status" aria-live="polite">
              {notice === 'checking' && 'Проверяем подтверждение оплаты…'}
              {notice === 'pending' && 'Ожидаем подтверждение платежа. Повторно оплачивать не нужно.'}
              {notice === 'paid' && 'Оплата подтверждена. Данные абонемента обновляются.'}
              {notice === 'failed' && 'Платёж не завершён. Вы можете повторить оплату.'}
              {notice === 'error' && 'Пока не удалось проверить платёж. Не оплачивайте повторно — проверьте статус позже.'}
              {['pending', 'error'].includes(notice) && <button className="pc-text-button" onClick={() => setPaymentCheck((value) => value + 1)}>Проверить оплату</button>}
            </div>}
            {invoices.length > 0 ? <>
              <div className="pc-total"><span>К оплате</span><strong>{money(totalDue)}</strong></div>
              <div className="pc-invoices">
                {invoices.map((invoice) => <div key={invoice.id} className="pc-invoice">
                  <div><h3>{invoice.title}</h3><p>{invoice.number ? `Счёт № ${invoice.number}` : 'Оплата абонемента'}{invoice.dueAt ? ` · до ${formatDate(invoice.dueAt)}` : ''}</p></div>
                  {invoices.length > 1 && <strong>{money(invoice.amount)}</strong>}
                  {invoice.canPay ? <button className="pc-pay" disabled={!!payingId || !!error || ['checking', 'pending', 'error'].includes(notice || '')}
                    onClick={() => void pay(invoice.id)}>
                    {payingId === invoice.id ? 'Открываем оплату…' : `Оплатить ${money(invoice.amount)}`}<ArrowUpRight size={19} aria-hidden="true" />
                  </button> : <p className="pc-muted">Для оплаты этого счёта обратитесь в студию.</p>}
                </div>)}
              </div>
              <p className="pc-payment-help">После подтверждения платежа данные абонемента обновятся.</p>
            </> : <div className="pc-no-invoice"><Check size={22} aria-hidden="true" /><div><h3>Сейчас счетов к оплате нет</h3><p>Новый счёт появится здесь, когда студия его выставит.</p></div></div>}
            {payError && <p className="pc-pay-error" role="alert">{payError}</p>}
          </section>
        </>}
      </main>
      <footer className="pc-footer">Студия современной хореографии «Манера»</footer>
    </div>
  );
}
