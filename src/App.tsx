import { lazy, Suspense, useMemo, useEffect, useRef, useState } from 'react';
import { Landing } from './components/Landing';
import { MobileOnlyGate } from './components/MobileOnlyGate';
import { PinLogin } from './components/auth/PinLogin';
import { ActivationPinPage } from './components/auth/ActivationPinPage';
import { ParentDashboard } from './components/parent/ParentDashboard';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PublicPaymentSessionPage } from './components/payments/PublicPaymentSessionPage';
import { PublicPaymentSuccessPage } from './components/payments/PublicPaymentSuccessPage';
import { Toaster } from './components/ui/sonner';
import { toast } from 'sonner';
import { useMediaQuery } from './hooks/useMediaQuery';
import { publicSiteConfig } from './lib/publicSiteConfig';
import './styles/landing-v2.css';
import { UserRole, Task, Notification, News, Document, Payment, Child, User, Event, Group, Employee, FinanceStats, MonthlyData, Expense } from './types';
import { createNewsNotification, createEventNotification, createEventUpdateNotification } from './utils/notifications';
import {
  createProviderPayment,
  clearAuth,
  createDocument as createDocumentApi,
  createNews as createNewsApi,
  createTask as createTaskApi,
  deleteDocument as deleteDocumentApi,
  deleteNews as deleteNewsApi,
  getStoredRole,
  loadCurrentUser,
  loadParentCabinet,
  ParentCabinetData,
  loadDocuments,
  loadMyNotifications,
  loadNews,
  loadOwnerAutomations,
  loadOwnerEmployees,
  loadOwnerExpenses,
  loadOwnerFinanceSummary,
  loadOwnerGroups,
  loadOwnerNotifications,
  loadTasks,
  logout as logoutApi,
  BackendUser,
  updateDocument as updateDocumentApi,
  updateNews as updateNewsApi,
  loginWithPin,
} from './lib/backendApi';

type AppState = 'landing' | 'login' | 'dashboard' | 'activation' | 'payment-session' | 'payment-success';

const OwnerDashboard = lazy(() => import('./components/owner/OwnerDashboard').then((module) => ({ default: module.OwnerDashboard })));
const AdminDashboard = lazy(() => import('./components/admin/AdminDashboard').then((module) => ({ default: module.AdminDashboard })));
const TeacherDashboard = lazy(() => import('./components/teacher/TeacherDashboard').then((module) => ({ default: module.TeacherDashboard })));

function readAppStateFromUrl(): { appState: AppState; token: string | null } {
  if (typeof window === 'undefined') {
    return { appState: 'landing', token: null };
  }
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  const activationMatch = path.match(/^\/activate\/([^/]+)$/);
  if (activationMatch) {
    return { appState: 'activation', token: decodeURIComponent(activationMatch[1] || '') };
  }
  const paymentSessionMatch = path.match(/^\/pay\/session\/([^/]+)$/);
  if (paymentSessionMatch) {
    return { appState: 'payment-session', token: decodeURIComponent(paymentSessionMatch[1] || '') };
  }
  const paymentSuccessMatch = path.match(/^\/pay\/success\/([^/]+)$/);
  if (paymentSuccessMatch) {
    return { appState: 'payment-success', token: decodeURIComponent(paymentSuccessMatch[1] || '') };
  }
  if (path === '/login') {
    return { appState: 'login', token: null };
  }
  return { appState: 'landing', token: null };
}

function parseWeekdays(scheduleValue: string): number[] {
  const aliases: Record<number, string[]> = {
    1: ['пн', 'пон', 'понедельник', 'mon', 'monday'],
    2: ['вт', 'вто', 'вторник', 'tue', 'tuesday'],
    3: ['ср', 'сре', 'среда', 'wed', 'wednesday'],
    4: ['чт', 'чет', 'четверг', 'thu', 'thursday'],
    5: ['пт', 'пят', 'пятница', 'fri', 'friday'],
    6: ['сб', 'суб', 'суббота', 'sat', 'saturday'],
    0: ['вс', 'воск', 'воскресенье', 'sun', 'sunday'],
  };
  const tokens = scheduleValue
    .toLowerCase()
    .split(/[^a-zA-Zа-яА-Я0-9]+/)
    .filter(Boolean);
  const result = new Set<number>();
  for (const token of tokens) {
    Object.entries(aliases).forEach(([weekdayText, names]) => {
      if (names.some((name) => token === name || token.startsWith(name))) {
        result.add(Number(weekdayText));
      }
    });
  }
  return Array.from(result.values()).sort();
}

function parseTimeRange(value: string): { start: string; end: string } | null {
  const match = value.match(/(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})/);
  if (!match) {
    return null;
  }
  const [, sh, sm, eh, em] = match;
  const startH = Number(sh);
  const startM = Number(sm);
  const endH = Number(eh);
  const endM = Number(em);
  if (
    !Number.isFinite(startH) ||
    !Number.isFinite(startM) ||
    !Number.isFinite(endH) ||
    !Number.isFinite(endM) ||
    startH > 23 ||
    endH > 23 ||
    startM > 59 ||
    endM > 59
  ) {
    return null;
  }
  return {
    start: `${String(startH).padStart(2, '0')}:${String(startM).padStart(2, '0')}`,
    end: `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`,
  };
}

function buildOwnerEvents(groups: Group[], employees: Employee[]): Event[] {
  const today = new Date();
  const employeeNameById = new Map(employees.map((employee) => [employee.id, employee.name]));
  const seen = new Set<string>();
  const rows: Event[] = [];

  groups.forEach((group) => {
    const scheduleSource = `${group.schedule || ''} ${String((group as any).time || '')}`.trim();
    const weekdays = parseWeekdays(scheduleSource);
    const timeRange = parseTimeRange(String((group as any).time || group.schedule || ''));
    if (weekdays.length === 0 || !timeRange) {
      return;
    }

    for (let offset = 0; offset < 14; offset += 1) {
      const date = new Date(today);
      date.setHours(0, 0, 0, 0);
      date.setDate(today.getDate() + offset);
      if (date.getDay() !== undefined && !weekdays.includes(date.getDay())) {
        continue;
      }

      const [startHour, startMinute] = timeRange.start.split(':').map(Number);
      date.setHours(startHour, startMinute, 0, 0);
      const key = `${group.id}|${date.toISOString().slice(0, 10)}|${timeRange.start}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      rows.push({
        id: `owner-event-${group.id}-${date.toISOString().slice(0, 10)}-${timeRange.start.replace(':', '')}`,
        title: 'Занятие',
        groupId: group.id,
        groupName: group.name,
        date,
        startTime: timeRange.start,
        endTime: timeRange.end,
        teacherId: group.teacherId || '',
        teacherName: group.teacherName || employeeNameById.get(group.teacherId || '') || 'Преподаватель',
      });
    }
  });

  return rows.sort((a, b) => a.date.getTime() - b.date.getTime());
}

export default function App() {
  const initialRoute = readAppStateFromUrl();
  const isDesktopWide = useMediaQuery('(min-width: 1024px)');
  const emptyOwnerStats: FinanceStats = {
    totalIncome: 0,
    totalExpenses: 0,
    netProfit: 0,
    revenueGrowth: 0,
    churnRate: 0,
    trialConversion: 0,
  };

  const savedRole = getStoredRole();
  const initialState = initialRoute.appState === 'landing' && savedRole ? 'dashboard' : initialRoute.appState;
  const [appState, setAppState] = useState<AppState>(initialState);
  const [routeToken, setRouteToken] = useState<string | null>(initialRoute.token);
  const [currentUserRole, setCurrentUserRole] = useState<UserRole>(savedRole || 'parent');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [newsEvents, setNewsEvents] = useState<News[]>([]);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [backendUser, setBackendUser] = useState<BackendUser | null>(null);
  const [parentCabinet, setParentCabinet] = useState<ParentCabinetData | null>(null);
  const [parentError, setParentError] = useState<string | null>(null);
  const [isParentStateLoading, setIsParentStateLoading] = useState(false);
  const [ownerGroups, setOwnerGroups] = useState<Group[]>([]);
  const [ownerEmployees, setOwnerEmployees] = useState<Employee[]>([]);
  const [ownerStats, setOwnerStats] = useState<FinanceStats>(emptyOwnerStats);
  const [ownerMonthlyData, setOwnerMonthlyData] = useState<MonthlyData[]>([]);
  const [ownerExpenses, setOwnerExpenses] = useState<Expense[]>([]);
  const [ownerAutomationCount, setOwnerAutomationCount] = useState(0);
  const parentSyncInFlightRef = useRef(false);
  const parentSyncEpochRef = useRef(0);
  const isBackendOwnerSession = currentUserRole === 'owner' && backendUser !== null;

  const currentUser: User = backendUser ?? {
    id: `session-${currentUserRole}`,
    name: currentUserRole === 'owner' ? 'Владелец' : 'Пользователь',
    phone: '',
    role: currentUserRole,
  };
  const ownerScheduleEvents = useMemo(
    () => buildOwnerEvents(ownerGroups, ownerEmployees),
    [ownerGroups, ownerEmployees],
  );

  const navigateToState = (nextState: AppState, path: string, token: string | null = null) => {
    window.history.replaceState(null, '', path);
    setRouteToken(token);
    setAppState(nextState);
  };

  const openLanding = () => navigateToState('landing', '/');
  const openLogin = () => navigateToState('login', '/login');
  const openDashboard = () => navigateToState('dashboard', '/');

  const syncParentState = async () => {
    if (parentSyncInFlightRef.current) return;
    parentSyncInFlightRef.current = true;
    const epoch = parentSyncEpochRef.current;
    setIsParentStateLoading(true);
    try {
      const [user, cabinet] = await Promise.all([loadCurrentUser(), loadParentCabinet()]);
      if (epoch !== parentSyncEpochRef.current) return;
      setBackendUser(user);
      setParentCabinet(cabinet);
      setParentError(null);
    } catch (error) {
      if (epoch !== parentSyncEpochRef.current) return;
      setParentError(error instanceof Error && error.message.includes('Сессия истекла')
        ? error.message : 'Не удалось обновить абонемент и оплату. Попробуйте ещё раз.');
    } finally {
      if (epoch === parentSyncEpochRef.current) {
        setIsParentStateLoading(false);
        parentSyncInFlightRef.current = false;
      }
    }
  };

  const syncServerState = async (role?: UserRole) => {
    const effectiveRole = role ?? currentUserRole;

    if (effectiveRole === 'parent') {
      await syncParentState();
      setTasks([]);
      setOwnerGroups([]);
      setOwnerEmployees([]);
      setOwnerStats(emptyOwnerStats);
      setOwnerMonthlyData([]);
      setOwnerExpenses([]);
      setOwnerAutomationCount(0);
      return;
    }

    try {
      const user = await loadCurrentUser();
      setBackendUser(user);
    } catch {
      setBackendUser(null);
    }
    parentSyncEpochRef.current += 1;
    parentSyncInFlightRef.current = false;
    setParentCabinet(null);
    setParentError(null);
    setIsParentStateLoading(false);

    if (effectiveRole === 'owner' || effectiveRole === 'admin' || effectiveRole === 'teacher') {
      // Admin already has the same backend access as owner for all of these.
      // Teacher only has read access to groups/employees (see _require_staff
      // on the backend) -- the rest 403 and Promise.allSettled quietly falls
      // back to empty state for those, no separate code path needed.
      const [serverTasks, serverNews, serverDocuments, groups, employees, financeSummary, expenses, automations, ownerNotifications] = await Promise.allSettled([
        loadTasks(),
        loadNews(),
        loadDocuments(),
        loadOwnerGroups(),
        loadOwnerEmployees(),
        loadOwnerFinanceSummary(),
        loadOwnerExpenses(),
        loadOwnerAutomations(),
        loadOwnerNotifications({ status_filter: 'all', limit: 1000 }),
      ]);
      setTasks(serverTasks.status === 'fulfilled' ? serverTasks.value : []);
      setNewsEvents(serverNews.status === 'fulfilled' ? serverNews.value : []);
      setDocuments(serverDocuments.status === 'fulfilled' ? serverDocuments.value : []);
      setOwnerGroups(groups.status === 'fulfilled' ? groups.value : []);
      setOwnerEmployees(employees.status === 'fulfilled' ? employees.value : []);
      setOwnerStats(financeSummary.status === 'fulfilled' ? financeSummary.value.stats : emptyOwnerStats);
      setOwnerMonthlyData(financeSummary.status === 'fulfilled' ? financeSummary.value.monthlyData : []);
      setOwnerExpenses(expenses.status === 'fulfilled' ? expenses.value : []);
      setOwnerAutomationCount(automations.status === 'fulfilled' ? automations.value.length : 0);
      setNotifications(ownerNotifications.status === 'fulfilled' ? ownerNotifications.value : []);
      return;
    }

    setTasks([]);
    setNewsEvents([]);
    setDocuments([]);
    setNotifications([]);
    setOwnerGroups([]);
    setOwnerEmployees([]);
    setOwnerStats(emptyOwnerStats);
    setOwnerMonthlyData([]);
    setOwnerExpenses([]);
    setOwnerAutomationCount(0);
  };

  useEffect(() => {
    const savedRole = getStoredRole();
    const allowedRole = savedRole === 'owner' || savedRole === 'parent' || savedRole === 'admin' || savedRole === 'teacher' ? savedRole : null;
    const initialUrlRoute = readAppStateFromUrl();
    const isStandalonePublicRoute = ['activation', 'payment-session', 'payment-success'].includes(initialUrlRoute.appState);
    // A guest on /login already renders the login screen correctly (see readAppStateFromUrl
    // above); the session-bootstrap 401 below must not bounce them off it (see audit F-02).
    const isLoginRoute = initialUrlRoute.appState === 'login';
    if (allowedRole) {
      setCurrentUserRole(allowedRole);
      if (!isStandalonePublicRoute) {
        setAppState('dashboard');
      }
    } else if (savedRole) {
      clearAuth();
      setCurrentUserRole('parent');
      if (!isStandalonePublicRoute) {
        setAppState(initialUrlRoute.appState);
      }
    }
    if (savedRole && !allowedRole) {
      return;
    }
    if (isStandalonePublicRoute) {
      return;
    }

    const bootstrap = async () => {
      try {
        const serverUser = await loadCurrentUser();
        const serverRole = serverUser.role;
        if (serverRole !== 'owner' && serverRole !== 'parent' && serverRole !== 'admin' && serverRole !== 'teacher') {
          clearAuth();
          setCurrentUserRole('parent');
          openLanding();
          return;
        }
        if (allowedRole !== serverRole) {
          setCurrentUserRole(serverRole);
        }
        await syncServerState(serverRole);
        openDashboard();
      } catch (error) {
        if (allowedRole === 'parent' && !(error instanceof Error && error.message.includes('Сессия истекла'))) {
          setParentError('Не удалось загрузить кабинет. Проверьте соединение и повторите попытку.');
          setIsParentStateLoading(false);
          openDashboard();
          return;
        }
        clearAuth();
        setCurrentUserRole('parent');
        if (!isLoginRoute) {
          openLanding();
        }
      }
    };

    void bootstrap();
  }, []);

  useEffect(() => {
    if (appState !== 'dashboard' || currentUserRole !== 'parent') {
      return;
    }

    const refresh = () => {
      void syncParentState();
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refresh();
      }
    };

    const intervalId = window.setInterval(() => {
      if (!document.hidden) {
        refresh();
      }
    }, 30000);

    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [appState, currentUserRole]);

  // Watchdog: some mobile browsers (notably iOS Safari) occasionally fail to
  // undo the pointer-events lock a popover/dropdown/dialog sets on <body>
  // while open, leaving the whole page unresponsive to taps until reload.
  // If nothing is actually open anymore but the lock is still there, clear it.
  useEffect(() => {
    const intervalId = window.setInterval(() => {
      if (document.body.style.pointerEvents !== 'none') return;
      const somethingOpen = document.querySelector(
        '[data-state="open"], [data-slot$="-overlay"], [role="alertdialog"]',
      );
      if (!somethingOpen) {
        document.body.style.pointerEvents = '';
      }
    }, 500);
    return () => window.clearInterval(intervalId);
  }, []);

  const handlePinLogin = async (phone: string, pin: string) => {
    const role = await loginWithPin(phone, pin);

    try {
      await syncServerState(role);
    } catch {
      // The parent page renders an explicit retry state when its API is unavailable.
    }

    setCurrentUserRole(role);
    openDashboard();
  };

  const handleActivationComplete = async () => {
    try {
      const user = await loadCurrentUser();
      setCurrentUserRole(user.role);
      await syncServerState(user.role);
    } catch {
      setCurrentUserRole('parent');
      await syncServerState('parent');
    }
    openDashboard();
  };

  const handleLogout = async () => {
    try {
      await logoutApi();
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('Сессия истекла'))) {
        toast.error('Не удалось завершить сеанс. Проверьте соединение и попробуйте ещё раз.');
        return;
      }
    }
    clearAuth();
    openLanding();
    setRouteToken(null);
    setBackendUser(null);
    parentSyncEpochRef.current += 1;
    parentSyncInFlightRef.current = false;
    setParentCabinet(null);
    setParentError(null);
    setIsParentStateLoading(false);
    setDocuments([]);
    setOwnerGroups([]);
    setOwnerEmployees([]);
    setOwnerStats(emptyOwnerStats);
    setOwnerMonthlyData([]);
    setOwnerExpenses([]);
    setOwnerAutomationCount(0);
  };

  // Функция для добавления задачи
  const addTask = (task: Task) => {
    setTasks((prev) => [task, ...prev]);
    createTaskApi(task)
      .then((createdTask) => {
        setTasks((prev) => prev.map((item) => (item.id === task.id ? createdTask : item)));
      })
      .catch(() => {
        // При ошибке API оставляем оптимистичное локальное состояние.
      });
  };

  // Функция для добавления уведомления
  const addNotification = (notification: Notification) => {
    setNotifications(prev => [notification, ...prev]);
  };

  // Функции для управления новостями и мероприятиями
  const handleCreateNewsEvent = (newsEvent: Partial<News>) => {
    const newNewsEvent: News = {
      id: `news-${Date.now()}`,
      title: newsEvent.title || '',
      content: newsEvent.content || '',
      date: new Date(),
      published: newsEvent.published ?? false,
      image: newsEvent.image,
      isEvent: newsEvent.isEvent ?? false,
      eventType: newsEvent.eventType,
      eventDate: newsEvent.eventDate,
      eventLocation: newsEvent.eventLocation,
      eventFee: newsEvent.eventFee,
      eventDeadline: newsEvent.eventDeadline,
      requiresPayment: newsEvent.requiresPayment,
      maxParticipants: newsEvent.maxParticipants,
      currentParticipants: newsEvent.currentParticipants ?? 0,
    };

    setNewsEvents((prev) => [newNewsEvent, ...prev]);

    createNewsApi(newNewsEvent)
      .then((createdNews) => {
        setNewsEvents((prev) => prev.map((item) => (item.id === newNewsEvent.id ? createdNews : item)));
      })
      .catch(() => {
        // При ошибке API оставляем локально созданную запись.
      });

    // Создаем уведомление для родителей, если публикуется
    if (newNewsEvent.published) {
      if (newNewsEvent.isEvent) {
        addNotification(createEventNotification(newNewsEvent));
      } else {
        addNotification(createNewsNotification(newNewsEvent));
      }
    }
  };

  const handleUpdateNewsEvent = (id: string, updates: Partial<News>) => {
    updateNewsApi(id, updates).catch(() => {
      // Локальное состояние уже обновится ниже.
    });

    setNewsEvents(prev => {
      const updated = prev.map(item => {
        if (item.id === id) {
          const updatedItem = { ...item, ...updates };
          
          // Если мероприятие только что опубликовали
          if (!item.published && updates.published && updatedItem.isEvent) {
            addNotification(createEventNotification(updatedItem));
          }
          // Если новость только что опубликовали
          else if (!item.published && updates.published && !updatedItem.isEvent) {
            addNotification(createNewsNotification(updatedItem));
          }
          // Если уже было опубликовано и обновили важные поля мероприятия
          else if (item.published && updatedItem.isEvent && 
                   (updates.eventDate || updates.eventLocation || updates.eventFee || updates.eventDeadline)) {
            addNotification(createEventUpdateNotification(updatedItem));
          }
          
          return updatedItem;
        }
        return item;
      });
      return updated;
    });
  };

  const handleDeleteNewsEvent = (id: string) => {
    deleteNewsApi(id).catch(() => {
      // Не блокируем UI при сбое API.
    });
    setNewsEvents(prev => prev.filter(item => item.id !== id));
  };

  // Функции для управления документами
  const handleAddDocument = (document: Omit<Document, 'id' | 'createdAt' | 'updatedAt'>) => {
    const newDocument: Document = {
      ...document,
      id: `doc-${Date.now()}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    setDocuments((prev) => [newDocument, ...prev]);

    createDocumentApi(newDocument)
      .then((createdDocument) => {
        setDocuments((prev) => prev.map((item) => (item.id === newDocument.id ? createdDocument : item)));
      })
      .catch(() => {
        // Оставляем локально добавленный документ.
      });
  };

  const handleUpdateDocument = (id: string, updates: Partial<Document>) => {
    updateDocumentApi(id, updates).catch(() => {
      // Локальное состояние уже обновится ниже.
    });

    setDocuments(prev => {
      const updated = prev.map(doc => {
        if (doc.id === id) {
          return { ...doc, ...updates, updatedAt: new Date() };
        }
        return doc;
      });
      return updated;
    });
  };

  const handleDeleteDocument = (id: string) => {
    deleteDocumentApi(id).catch(() => {
      // Не блокируем UI.
    });
    setDocuments(prev => prev.filter(doc => doc.id !== id));
  };

  const handleParentOnlinePayment = async (paymentId: string) => {
    try {
      const successUrl = `${window.location.origin}/?payment=success`;
      const failUrl = `${window.location.origin}/?payment=fail`;
      const provider = await createProviderPayment({
        payment_id: paymentId,
        success_url: successUrl,
        fail_url: failUrl,
      });

      const destination = new URL(provider.payment_url, window.location.origin);
      if (destination.protocol !== 'https:' && destination.origin !== window.location.origin) {
        throw new Error('Не удалось получить безопасную ссылку для оплаты.');
      }
      window.localStorage.setItem('manera_pending_provider_payment_id', paymentId);
      window.localStorage.setItem('manera_pending_provider_parent_id', currentUser.id);
      window.location.href = provider.payment_url;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось начать оплату. Попробуйте еще раз.');
      throw error;
    }
  };

  const activationTargetUrl = typeof window === 'undefined' ? publicSiteConfig.siteUrl : window.location.href;
  const activationGate = appState === 'activation' && isDesktopWide ? (
    <MobileOnlyGate targetUrl={activationTargetUrl}
      title="Активация кабинета доступна только с телефона"
      description="Откройте ссылку активации на мобильном устройстве и создайте PIN-код там." />
  ) : null;

  return (
    <ErrorBoundary>
    <Suspense fallback={<div role="status" className="min-h-screen flex items-center justify-center">Загружаем кабинет…</div>}>
    <div className="min-h-screen">
      {appState === 'landing' && (
        <Landing 
          onLogin={openLogin} 
          onAddTask={addTask}
          onAddNotification={addNotification}
        />
      )}

      {appState === 'login' && (
          <PinLogin
            onBack={openLanding}
            onLogin={handlePinLogin}
          />
      )}

      {appState === 'activation' && routeToken && (
        activationGate ?? (
          <ActivationPinPage
            token={routeToken}
            onActivated={handleActivationComplete}
            onGoLogin={openLogin}
          />
        )
      )}

      {appState === 'payment-session' && routeToken && (
        <PublicPaymentSessionPage token={routeToken} />
      )}

      {appState === 'payment-success' && routeToken && (
        <PublicPaymentSuccessPage token={routeToken} />
      )}

      {appState === 'dashboard' && currentUserRole === 'parent' && (
        <ParentDashboard
          user={currentUser}
          data={parentCabinet}
          loading={isParentStateLoading}
          error={parentError}
          onRefresh={() => syncParentState()}
          onLogout={handleLogout}
          onPayOnline={handleParentOnlinePayment}
        />
      )}

      {appState === 'dashboard' && currentUserRole === 'owner' && (
        <OwnerDashboard
          user={currentUser}
          onLogout={handleLogout}
          tasks={tasks}
          events={isBackendOwnerSession ? ownerScheduleEvents : []}
          payments={[]}
          groups={isBackendOwnerSession ? ownerGroups : []}
          employees={isBackendOwnerSession ? ownerEmployees : []}
          stats={isBackendOwnerSession ? ownerStats : emptyOwnerStats}
          monthlyData={isBackendOwnerSession ? ownerMonthlyData : []}
          expenses={isBackendOwnerSession ? ownerExpenses : []}
          notifications={notifications}
          automationCount={isBackendOwnerSession ? ownerAutomationCount : 0}
        />
      )}

      {appState === 'dashboard' && currentUserRole === 'admin' && (
        <AdminDashboard
          user={currentUser}
          onLogout={handleLogout}
          tasks={tasks}
          events={ownerScheduleEvents}
          groups={ownerGroups}
          newsEvents={newsEvents}
          documents={documents}
          notifications={notifications}
        />
      )}

      {appState === 'dashboard' && currentUserRole === 'teacher' && (
        <TeacherDashboard
          user={currentUser}
          onLogout={handleLogout}
          groups={ownerGroups}
          events={ownerScheduleEvents}
        />
      )}

      <Toaster
        position="top-right"
        expand={false}
        richColors
        closeButton
        duration={3000}
      />
    </div>
    </Suspense>
    </ErrorBoundary>
  );
}
