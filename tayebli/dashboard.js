"use strict";

(function () {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const state = { csrf: "", user: null, language: localStorage.getItem("tayebli-language") || "fr" };
  const toast = $("#toast");

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[char]);
  }

  function words(fr, ar) {
    return state.language === "ar" ? ar : fr;
  }

  function setLanguage(language) {
    state.language = language;
    localStorage.setItem("tayebli-language", language);
    document.documentElement.lang = language;
    document.documentElement.dir = language === "ar" ? "rtl" : "ltr";
    $$("[data-fr][data-ar]").forEach((element) => { element.textContent = element.dataset[language]; });
    $$("[data-fr-placeholder][data-ar-placeholder]").forEach((element) => {
      element.placeholder = element.dataset[language + "Placeholder"];
    });
    $$("[data-language-toggle]").forEach((button) => { button.textContent = language === "fr" ? "عربي" : "FR"; });
    renderNotifications();
  }

  function showToast(message, isError = false) {
    if (!toast) return;
    toast.textContent = message;
    toast.style.background = isError ? "#9b443d" : "";
    toast.classList.add("show");
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove("show"), 3200);
  }

  function showAlert(message, isError = false) {
    const alert = $("#authAlert");
    if (!alert) return showToast(message, isError);
    alert.hidden = false;
    alert.classList.toggle("error", isError);
    alert.textContent = message;
  }

  async function getCsrf() {
    const response = await fetch("/api/auth/csrf", { credentials: "same-origin", cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not initialize a secure session.");
    state.csrf = data.csrfToken;
  }

  async function api(url, options = {}) {
    const method = options.method || "GET";
    const headers = new Headers(options.headers || {});
    if (!["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) {
      if (!state.csrf) await getCsrf();
      headers.set("X-CSRF-Token", state.csrf);
      headers.set("Content-Type", "application/json");
    }
    const response = await fetch(url, {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
      body: options.body == null ? undefined : JSON.stringify(options.body)
    });
    let data;
    try { data = await response.json(); } catch { data = {}; }
    if (!response.ok) {
      const error = new Error(data.error || words("Une erreur est survenue.", "حدث خطأ."));
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function pageForRole(role) {
    return ({ client: "/client.html", provider: "/provider.html", admin: "/admin.html" })[role] || "/login.html";
  }

  async function requireRole(role) {
    try {
      const result = await api("/api/auth/me");
      state.user = result.user;
      if (state.user.role !== role) {
        window.location.replace(pageForRole(state.user.role));
        return false;
      }
      const name = $("#userName");
      if (name) name.textContent = state.user.name;
      const initials = $("#userInitials");
      if (initials) initials.textContent = state.user.name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
      return true;
    } catch (error) {
      if (error.status === 401) {
        window.location.replace("/login.html");
        return false;
      }
      throw error;
    }
  }

  function statusBadge(status) {
    return '<span class="badge ' + escapeHtml(status) + '">' + escapeHtml(words(
      ({ pending: "En attente", confirmed: "Confirmée", rejected: "Refusée", cancelled: "Annulée", paid: "Payée", completed: "Terminée", approved: "Validé", active: "Actif", suspended: "Suspendu", resolved: "Résolu", open: "Ouvert" })[status] || status,
      ({ pending: "قيد الانتظار", confirmed: "مؤكد", rejected: "مرفوض", cancelled: "ملغى", paid: "مدفوع", completed: "مكتمل", approved: "تم التحقق", active: "نشط", suspended: "موقوف", resolved: "تم الحل", open: "مفتوح" })[status] || status
    )) + "</span>";
  }

  function money(amount) {
    return new Intl.NumberFormat(state.language === "ar" ? "ar-DZ" : "fr-DZ").format(Number(amount) || 0) + " " + words("DA", "دج");
  }

  function renderNotifications() {
    if (!state.notifications) return;
    const list = $("#notificationsList");
    if (!list) return;
    if (!state.notifications.length) {
      list.innerHTML = '<div class="empty">' + words("Aucune notification pour le moment.", "لا توجد إشعارات حالياً.") + "</div>";
      return;
    }
    list.innerHTML = state.notifications.map((item) => {
      const title = state.language === "ar" ? item.title_ar : item.title_fr;
      const body = state.language === "ar" ? item.body_ar : item.body_fr;
      return '<div class="notification-row ' + (item.read_at ? "read" : "") + '">' +
        '<span class="notification-dot"></span><span><strong>' + escapeHtml(title) + '</strong><small>' + escapeHtml(body) +
        '<br>' + escapeHtml(new Date(item.created_at).toLocaleString(state.language === "ar" ? "ar-DZ" : "fr-DZ")) +
        (!item.read_at ? ' · <button class="text-button" type="button" data-mark-read="' + escapeHtml(item.id) + '">' + words("Marquer lu", "تحديد كمقروء") + "</button>" : "") +
        "</small></span></div>";
    }).join("");
  }

  async function loadNotifications() {
    const data = await api("/api/notifications");
    state.notifications = data.notifications;
    renderNotifications();
  }

  async function setupPush() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      throw new Error(words("Les notifications push ne sont pas prises en charge par ce navigateur.", "هذا المتصفح لا يدعم الإشعارات الفورية."));
    }
    const config = await api("/api/public/config");
    if (!config.pushEnabled || !config.vapidPublicKey) {
      throw new Error(words("Les notifications push ne sont pas encore configurées sur ce serveur.", "لم يتم إعداد الإشعارات الفورية على هذا الخادم."));
    }
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error(words("Autorisez les notifications dans votre navigateur.", "يرجى السماح بالإشعارات في المتصفح."));
    const registration = await navigator.serviceWorker.register("/service-worker.js");
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      const key = config.vapidPublicKey.replace(/-/g, "+").replace(/_/g, "/");
      const padding = "=".repeat((4 - key.length % 4) % 4);
      const applicationServerKey = Uint8Array.from(atob(key + padding), (character) => character.charCodeAt(0));
      subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    }
    await api("/api/push-subscriptions", { method: "POST", body: { subscription: subscription.toJSON() } });
    showToast(words("Notifications activées.", "تم تفعيل الإشعارات."));
  }

  async function logout() {
    try {
      await api("/api/auth/logout", { method: "POST", body: {} });
      window.location.assign("/");
    } catch (error) {
      showToast(error.message, true);
    }
  }

  async function initAuthPage() {
    try {
      const current = await api("/api/auth/me");
      window.location.replace(pageForRole(current.user.role));
      return;
    } catch (error) {
      if (error.status !== 401) showAlert(error.message, true);
    }
    const loginForm = $("#loginForm");
    const registerForm = $("#registerForm");
    $$("[data-auth-tab]").forEach((button) => button.addEventListener("click", () => {
      const register = button.dataset.authTab === "register";
      loginForm.hidden = register;
      registerForm.hidden = !register;
      $$("[data-auth-tab]").forEach((tab) => tab.classList.toggle("active", tab === button));
      $("#authAlert").hidden = true;
    }));
    loginForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = $("button[type=submit]", loginForm);
      button.disabled = true;
      try {
        const result = await api("/api/auth/login", {
          method: "POST",
          body: { identifier: $("#loginIdentifier").value.trim(), password: $("#loginPassword").value }
        });
        window.location.assign(pageForRole(result.user.role));
      } catch (error) {
        showAlert(error.message, true);
      } finally {
        button.disabled = false;
      }
    });
    registerForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = $("button[type=submit]", registerForm);
      button.disabled = true;
      try {
        const result = await api("/api/auth/register", {
          method: "POST",
          body: {
            name: $("#registerName").value.trim(),
            email: $("#registerEmail").value.trim(),
            phone: $("#registerPhone").value.trim(),
            password: $("#registerPassword").value,
            role: $("#registerRole").value
          }
        });
        window.location.assign(pageForRole(result.user.role));
      } catch (error) {
        showAlert(error.message, true);
      } finally {
        button.disabled = false;
      }
    });
  }

  async function initClient() {
    const [bookingData, favoriteData] = await Promise.all([
      api("/api/client/bookings"),
      api("/api/client/favorites")
    ]);
    renderClientBookings(bookingData.bookings);
    renderFavorites(favoriteData.services);
    await loadNotifications();
    window.setInterval(() => loadNotifications().catch((error) => console.error("Could not refresh notifications", error.message)), 30000);
  }

  function renderClientBookings(bookings) {
    const container = $("#clientBookings");
    if (!bookings.length) {
      container.innerHTML = '<div class="empty">' + words("Vous n'avez pas encore envoyé de demande. Explorez les services et réservez en quelques clics.", "لم ترسل أي طلب بعد. اكتشف الخدمات واحجز بسهولة.") + '<br><a class="button" href="/">' + words("Découvrir les services", "اكتشف الخدمات") + "</a></div>";
      return;
    }
    container.innerHTML = bookings.map((booking) => {
      const period = booking.end_date ? booking.booking_date + " → " + booking.end_date : booking.booking_date;
      let actions = "";
      if (booking.status === "confirmed") actions += '<button class="button" type="button" data-pay="' + escapeHtml(booking.id) + '">' + words("Payer la réservation", "ادفع قيمة الحجز") + "</button>";
      if (booking.status === "paid" || booking.status === "completed") {
        actions += '<button class="button-secondary" type="button" data-review="' + escapeHtml(booking.id) + '">' + words("Laisser un avis", "أضف تقييماً") + "</button>";
        actions += '<button class="button-secondary" type="button" data-dispute="' + escapeHtml(booking.id) + '">' + words("Signaler un problème", "الإبلاغ عن مشكلة") + "</button>";
      }
      return '<article class="data-card"><div class="data-card-head"><div><h3>' + escapeHtml(booking.service_title) + '</h3><p>' + escapeHtml(booking.business_name) +
        " · " + escapeHtml(booking.city) + "<br>" + escapeHtml(period) + " · " + escapeHtml(booking.booking_time) + " · " +
        escapeHtml(booking.quantity) + " " + words("personne(s)", "شخص") + "<br>" + money(booking.total_dzd) +
        '</p></div>' + statusBadge(booking.status) + '</div><div class="data-card-actions">' + actions + '</div><div data-booking-extra="' + escapeHtml(booking.id) + '"></div></article>';
    }).join("");
  }

  function renderFavorites(services) {
    const container = $("#clientFavorites");
    if (!services.length) {
      container.innerHTML = '<div class="empty">' + words("Vos services favoris apparaîtront ici.", "ستظهر الخدمات المفضلة هنا.") + "</div>";
      return;
    }
    container.innerHTML = services.map((service) => '<article class="data-card"><div class="data-card-head"><div><h3>' +
      escapeHtml(service.title[state.language]) + '</h3><p>' + escapeHtml(service.provider.name) + " · " + escapeHtml(service.city) +
      "<br>" + money(service.price) + " / " + escapeHtml(service.unit) + '</p></div><button class="icon-button" type="button" data-unfavorite="' +
      escapeHtml(service.id) + '" aria-label="' + words("Retirer des favoris", "إزالة من المفضلة") + '">♥</button></div></article>').join("");
  }

  async function handleClientClick(event) {
    const payButton = event.target.closest("[data-pay]");
    const favoriteButton = event.target.closest("[data-unfavorite]");
    const reviewButton = event.target.closest("[data-review]");
    const disputeButton = event.target.closest("[data-dispute]");
    const readButton = event.target.closest("[data-mark-read]");
    if (payButton) {
      payButton.disabled = true;
      try {
        const result = await api("/api/payments/bookings/" + encodeURIComponent(payButton.dataset.pay), { method: "POST", body: {} });
        window.location.assign(result.checkoutUrl);
      } catch (error) {
        showToast(error.message, true);
        payButton.disabled = false;
      }
    } else if (favoriteButton) {
      try {
        await api("/api/client/favorites/" + encodeURIComponent(favoriteButton.dataset.unfavorite), { method: "DELETE", body: {} });
        const result = await api("/api/client/favorites");
        renderFavorites(result.services);
      } catch (error) { showToast(error.message, true); }
    } else if (reviewButton) {
      const target = $('[data-booking-extra="' + CSS.escape(reviewButton.dataset.review) + '"]');
      target.innerHTML = '<form class="inline-form" data-review-form="' + escapeHtml(reviewButton.dataset.review) + '"><div class="form-grid"><div class="field"><label>' +
        words("Note sur 5", "التقييم من 5") + '</label><select name="rating"><option value="5">5 — ★★★★★</option><option value="4">4 — ★★★★</option><option value="3">3 — ★★★</option><option value="2">2 — ★★</option><option value="1">1 — ★</option></select></div><div class="field full"><label>' +
        words("Votre avis", "رأيك") + '</label><textarea name="comment" maxlength="1500"></textarea></div><div class="form-actions"><button class="button" type="submit">' + words("Publier", "نشر") + "</button></div></div></form>";
    } else if (disputeButton) {
      const target = $('[data-booking-extra="' + CSS.escape(disputeButton.dataset.dispute) + '"]');
      target.innerHTML = '<form class="inline-form" data-dispute-form="' + escapeHtml(disputeButton.dataset.dispute) + '"><div class="field"><label>' +
        words("Décrivez le problème (10 caractères minimum)", "صف المشكلة (10 أحرف على الأقل)") + '</label><textarea name="reason" minlength="10" maxlength="2000" required></textarea></div><button class="button" type="submit">' +
        words("Envoyer à l'assistance", "إرسال إلى الدعم") + "</button></form>";
    } else if (readButton) {
      try {
        await api("/api/notifications/" + encodeURIComponent(readButton.dataset.markRead) + "/read", { method: "POST", body: {} });
        await loadNotifications();
      } catch (error) { showToast(error.message, true); }
    }
  }

  async function handleClientSubmit(event) {
    const reviewForm = event.target.closest("[data-review-form]");
    const disputeForm = event.target.closest("[data-dispute-form]");
    if (reviewForm) {
      event.preventDefault();
      try {
        await api("/api/client/bookings/" + encodeURIComponent(reviewForm.dataset.reviewForm) + "/review", {
          method: "POST",
          body: { rating: Number(reviewForm.elements.rating.value), comment: reviewForm.elements.comment.value }
        });
        showToast(words("Merci pour votre avis.", "شكراً على تقييمك."));
        reviewForm.remove();
      } catch (error) { showToast(error.message, true); }
    }
    if (disputeForm) {
      event.preventDefault();
      try {
        await api("/api/client/bookings/" + encodeURIComponent(disputeForm.dataset.disputeForm) + "/disputes", {
          method: "POST",
          body: { reason: disputeForm.elements.reason.value }
        });
        showToast(words("Votre demande a été transmise à l'assistance.", "تم إرسال طلبك إلى الدعم."));
        disputeForm.remove();
      } catch (error) { showToast(error.message, true); }
    }
  }

  async function initProvider() {
    const [profileData, servicesData, bookingData, categoryData, availabilityData, statsData] = await Promise.all([
      api("/api/provider/profile"),
      api("/api/provider/services"),
      api("/api/provider/bookings"),
      api("/api/categories"),
      api("/api/provider/availability"),
      api("/api/provider/stats")
    ]);
    const profile = profileData.profile || {};
    for (const [field, value] of Object.entries({
      businessName: profile.business_name || "",
      city: profile.city || "",
      wilaya: profile.wilaya || "",
      bio: profile.bio || "",
      address: profile.address || "",
      contactPhone: profile.contact_phone || ""
    })) {
      const input = $("#" + field);
      if (input) input.value = value;
    }
    const profileBadge = $("#providerReviewStatus");
    if (profileBadge) profileBadge.innerHTML = statusBadge(profile.status || "pending");
    $("#providerApprovalNote").hidden = profile.status === "approved";
    const categorySelect = $("#serviceCategory");
    categorySelect.innerHTML = categoryData.categories.map((category) => '<option value="' + escapeHtml(category.id) + '">' +
      escapeHtml(state.language === "ar" ? category.name_ar : category.name_fr) + "</option>").join("");
    renderProviderServices(servicesData.services);
    renderProviderBookings(bookingData.bookings);
    renderAvailability(availabilityData.availability);
    $("#providerGross").textContent = money(statsData.stats.gross_dzd);
    $("#providerCommission").textContent = money(statsData.stats.commission_dzd);
    $("#providerNet").textContent = money(statsData.stats.provider_net_dzd);
    await loadNotifications();
  }

  function renderProviderServices(services) {
    const container = $("#providerServices");
    $("#providerServiceCount").textContent = String(services.length);
    if (!services.length) {
      container.innerHTML = '<div class="empty">' + words("Vous n'avez pas encore ajouté de service.", "لم تضف أي خدمة بعد.") + "</div>";
      return;
    }
    container.innerHTML = services.map((service) => '<article class="data-card"><div class="data-card-head"><div><h3>' +
      escapeHtml(service.title_fr) + '</h3><p>' + escapeHtml(service.category_name_fr) + " · " + money(service.price_dzd) +
      " / " + escapeHtml(service.unit) + "</p></div>" + statusBadge(service.status) + "</div></article>").join("");
  }

  function renderProviderBookings(bookings) {
    const container = $("#providerBookings");
    const pending = bookings.filter((booking) => booking.status === "pending").length;
    $("#providerPendingCount").textContent = String(pending);
    if (!bookings.length) {
      container.innerHTML = '<div class="empty">' + words("Les nouvelles demandes apparaîtront ici.", "ستظهر طلبات الحجز الجديدة هنا.") + "</div>";
      return;
    }
    container.innerHTML = bookings.map((booking) => {
      let actions = "";
      if (booking.status === "pending") actions = '<button class="button" data-booking-status="confirmed" data-id="' + escapeHtml(booking.id) + '">' + words("Accepter", "قبول") +
        '</button><button class="button-danger" data-booking-status="rejected" data-id="' + escapeHtml(booking.id) + '">' + words("Refuser", "رفض") + "</button>";
      if (booking.status === "paid") actions = '<button class="button-secondary" data-booking-status="completed" data-id="' + escapeHtml(booking.id) + '">' + words("Marquer terminée", "تحديد كمكتمل") + "</button>";
      const dates = booking.end_date ? booking.booking_date + " → " + booking.end_date : booking.booking_date;
      return '<article class="data-card"><div class="data-card-head"><div><h3>' + escapeHtml(booking.service_title) + '</h3><p>' +
        escapeHtml(booking.client_name) + " · " + escapeHtml(booking.client_phone) + "<br>" + escapeHtml(dates) + " · " +
        escapeHtml(booking.booking_time) + " · " + escapeHtml(booking.quantity) + " " + words("personne(s)", "شخص") +
        "<br>" + money(booking.total_dzd) + (booking.message ? "<br>" + escapeHtml(booking.message) : "") +
        '</p></div>' + statusBadge(booking.status) + '</div><div class="data-card-actions">' + actions + "</div></article>";
    }).join("");
  }

  const weekdays = [
    ["Dimanche", "الأحد"], ["Lundi", "الاثنين"], ["Mardi", "الثلاثاء"], ["Mercredi", "الأربعاء"],
    ["Jeudi", "الخميس"], ["Vendredi", "الجمعة"], ["Samedi", "السبت"]
  ];

  function renderAvailability(entries) {
    const byDay = new Map(entries.map((entry) => [entry.weekday, entry]));
    $("#availabilityRows").innerHTML = weekdays.map((day, index) => {
      const entry = byDay.get(index);
      return '<label class="availability-row"><input type="checkbox" data-day="' + index + '" ' + (entry?.is_available ? "checked" : "") +
        '><span>' + words(day[0], day[1]) + '</span><input type="time" data-start="' + index + '" value="' + escapeHtml(entry?.start_time || "09:00") +
        '" aria-label="' + words("Heure de début", "وقت البداية") + '"><input type="time" data-end="' + index + '" value="' +
        escapeHtml(entry?.end_time || "17:00") + '" aria-label="' + words("Heure de fin", "وقت النهاية") + '"></label>';
    }).join("");
  }

  async function initAdmin() {
    const stats = await api("/api/admin/stats");
    $("#statUsers").textContent = String(stats.users.total || 0);
    $("#statProviders").textContent = String(stats.users.providers || 0);
    $("#statBookings").textContent = String(stats.bookings.total || 0);
    $("#statCommission").textContent = money(stats.bookings.commission_dzd || 0);
    $("#adminPending").textContent = String(Number(stats.pendingProviders) + Number(stats.pendingServices));
    $("#adminProvidersCount").textContent = String(stats.pendingProviders);
    $("#adminServicesCount").textContent = String(stats.pendingServices);
    await loadAdminTab("overview");
  }

  async function loadAdminTab(tab) {
    $$(".tab[data-admin-tab]").forEach((button) => button.classList.toggle("active", button.dataset.adminTab === tab));
    $$(".admin-panel").forEach((panel) => { panel.hidden = panel.dataset.adminPanel !== tab; });
    if (tab === "overview") {
      const [providers, services] = await Promise.all([api("/api/admin/providers"), api("/api/admin/services?status=pending")]);
      $("#adminOverview").innerHTML =
        '<div class="data-card"><div class="data-card-head"><div><h3>' + words("Profils à valider", "ملفات بانتظار التحقق") + '</h3><p>' + providers.providers.filter((item) => item.status === "pending").length +
        " " + words("profil(s)", "ملف") + '</p></div><a class="text-link" href="#" data-jump-admin="providers">' + words("Examiner →", "مراجعة ←") + '</a></div></div>' +
        '<div class="data-card"><div class="data-card-head"><div><h3>' + words("Services à modérer", "خدمات بانتظار المراجعة") + '</h3><p>' + services.services.length +
        " " + words("service(s)", "خدمة") + '</p></div><a class="text-link" href="#" data-jump-admin="services">' + words("Examiner →", "مراجعة ←") + "</a></div></div>";
    } else if (tab === "providers") {
      const data = await api("/api/admin/providers");
      $("#adminProviders").innerHTML = data.providers.map((provider) => '<article class="data-card"><div class="data-card-head"><div><h3>' +
        escapeHtml(provider.business_name || provider.name) + '</h3><p>' + escapeHtml(provider.name) + " · " + escapeHtml(provider.email) + "<br>" +
        escapeHtml(provider.city) + ", " + escapeHtml(provider.wilaya) + " · " + escapeHtml(provider.service_count) + " " + words("service(s)", "خدمة") +
        (provider.bio ? "<br>" + escapeHtml(provider.bio) : "") + '</p></div>' + statusBadge(provider.status) +
        '</div><div class="data-card-actions">' + (provider.status !== "approved" ? '<button class="button" data-provider-review="approved" data-id="' + escapeHtml(provider.user_id) + '">' + words("Valider", "موافقة") + "</button>" : "") +
        (provider.status !== "rejected" ? '<button class="button-danger" data-provider-review="rejected" data-id="' + escapeHtml(provider.user_id) + '">' + words("Refuser", "رفض") + "</button>" : "") +
        "</div></article>").join("") || '<div class="empty">' + words("Aucun profil prestataire.", "لا توجد ملفات لمقدمي الخدمات.") + "</div>";
    } else if (tab === "services") {
      const data = await api("/api/admin/services?status=pending");
      $("#adminServices").innerHTML = data.services.map((service) => '<article class="data-card"><div class="data-card-head"><div><h3>' +
        escapeHtml(service.title_fr) + '</h3><p>' + escapeHtml(service.business_name) + " · " + escapeHtml(service.category_id) + " · " +
        money(service.price_dzd) + " / " + escapeHtml(service.unit) + "<br>" + escapeHtml(service.city) + ", " + escapeHtml(service.wilaya) +
        (service.description_fr ? "<br>" + escapeHtml(service.description_fr) : "") + '</p></div>' + statusBadge(service.status) +
        '</div><div class="data-card-actions"><button class="button" data-service-review="approved" data-id="' + escapeHtml(service.id) + '">' + words("Publier", "نشر") +
        '</button><button class="button-danger" data-service-review="rejected" data-id="' + escapeHtml(service.id) + '">' + words("Refuser", "رفض") + "</button></div></article>").join("") ||
        '<div class="empty">' + words("Aucun service en attente de modération.", "لا توجد خدمات بانتظار المراجعة.") + "</div>";
    } else if (tab === "commissions") {
      const data = await api("/api/admin/categories");
      $("#adminCommissions").innerHTML = '<form class="data-card form-grid" id="categoryCreateForm"><div class="field"><label>' + words("Identifiant", "المعرف") +
        '</label><input name="id" required maxlength="40" pattern="[a-z0-9-]+"></div><div class="field"><label>' + words("Nom en français", "الاسم بالفرنسية") +
        '</label><input name="nameFr" required maxlength="100"></div><div class="field"><label>' + words("Nom en arabe", "الاسم بالعربية") +
        '</label><input name="nameAr" dir="auto" required maxlength="100"></div><div class="field"><label>' + words("Commission (%)", "العمولة (%)") +
        '</label><input name="commissionPercent" type="number" min="0" max="50" step="0.1" value="10" required></div><div class="form-actions"><button class="button" type="submit">' +
        words("Créer la catégorie", "إنشاء الفئة") + "</button></div></form>" + data.categories.map((category) => '<form class="data-card form-grid category-details-form" data-category="' + escapeHtml(category.id) +
        '"><div class="field"><label>' + words("Identifiant", "المعرف") + '</label><input value="' + escapeHtml(category.id) + '" disabled></div><div class="field"><label>' +
        words("Visible", "مرئي") + '</label><select name="active"><option value="true" ' + (category.active ? "selected" : "") + '>' + words("Oui", "نعم") + '</option><option value="false" ' + (!category.active ? "selected" : "") +
        '>' + words("Non", "لا") + '</option></select></div><div class="field"><label>' + words("Nom en français", "الاسم بالفرنسية") + '</label><input name="nameFr" value="' +
        escapeHtml(category.name_fr) + '" required maxlength="100"></div><div class="field"><label>' + words("Nom en arabe", "الاسم بالعربية") +
        '</label><input name="nameAr" value="' + escapeHtml(category.name_ar) + '" required maxlength="100" dir="auto"></div><div class="form-actions"><button class="button-secondary" type="submit">' +
        words("Mettre à jour la catégorie", "تحديث الفئة") + "</button></div></form>" +
        '<form class="data-card commission-form" data-category="' + escapeHtml(category.id) +
        '"><div class="data-card-head"><div><h3>' + escapeHtml(state.language === "ar" ? category.name_ar : category.name_fr) +
        '</h3><p>' + words("Commission prélevée sur les ventes payées", "العمولة على المبيعات المدفوعة") + '</p></div><span class="field" style="width:110px"><label>' +
        words("Taux (%)", "النسبة (%)") + '</label><input name="commissionPercent" type="number" min="0" max="50" step="0.1" value="' + escapeHtml(category.commission_percent) +
        '"></span></div><div class="data-card-actions"><button class="button" type="submit">' + words("Enregistrer", "حفظ") + "</button></div></form>").join("");
    } else if (tab === "bookings") {
      const data = await api("/api/admin/bookings");
      $("#adminBookings").innerHTML = data.bookings.map((booking) => '<article class="data-card"><div class="data-card-head"><div><h3>' +
        escapeHtml(booking.service_title) + '</h3><p>' + escapeHtml(booking.client_name) + " · " + escapeHtml(booking.business_name) + "<br>" +
        escapeHtml(booking.booking_date) + (booking.end_date ? " → " + escapeHtml(booking.end_date) : "") + " · " + money(booking.total_dzd) +
        '</p></div>' + statusBadge(booking.status) + "</div></article>").join("") || '<div class="empty">' + words("Aucune réservation.", "لا توجد حجوزات.") + "</div>";
    } else if (tab === "users") {
      const data = await api("/api/admin/users");
      $("#adminUsers").innerHTML = '<div class="table-wrap"><table><thead><tr><th>' + words("Compte", "الحساب") + '</th><th>' +
        words("Rôle", "الدور") + '</th><th>' + words("Statut", "الحالة") + '</th><th></th></tr></thead><tbody>' +
        data.users.map((user) => '<tr><td><strong>' + escapeHtml(user.name) + "</strong><br>" + escapeHtml(user.email) + "<br>" + escapeHtml(user.phone) +
          '</td><td>' + escapeHtml(user.role) + '</td><td>' + statusBadge(user.status) + '</td><td><button class="' + (user.status === "active" ? "button-danger" : "button-secondary") +
          '" data-user-status="' + (user.status === "active" ? "suspended" : "active") + '" data-id="' + escapeHtml(user.id) + '">' +
          (user.status === "active" ? words("Suspendre", "إيقاف") : words("Réactiver", "إعادة تفعيل")) + "</button></td></tr>").join("") +
        "</tbody></table></div>";
    } else if (tab === "disputes") {
      const data = await api("/api/admin/disputes");
      $("#adminDisputes").innerHTML = data.disputes.map((dispute) => '<article class="data-card"><div class="data-card-head"><div><h3>' +
        escapeHtml(dispute.service_title) + " · " + escapeHtml(dispute.client_name) + '</h3><p>' + escapeHtml(dispute.reason) + "<br>" +
        escapeHtml(dispute.created_at) + (dispute.resolution ? "<br>" + escapeHtml(dispute.resolution) : "") + '</p></div>' + statusBadge(dispute.status) +
        '</div>' + (dispute.status === "open" ? '<form class="resolve-form" data-dispute-id="' + escapeHtml(dispute.id) +
          '"><div class="field"><label>' + words("Décision / réponse", "القرار / الرد") + '</label><textarea name="resolution" minlength="5" maxlength="2000" required></textarea></div><button class="button" type="submit">' +
          words("Clôturer la réclamation", "إغلاق الشكوى") + "</button></form>" : "") + "</article>").join("") ||
        '<div class="empty">' + words("Aucune réclamation.", "لا توجد شكاوى.") + "</div>";
    }
  }

  async function handleProviderSubmit(event) {
    if (event.target.id === "providerProfileForm") {
      event.preventDefault();
      const form = event.target;
      try {
        const result = await api("/api/provider/profile", { method: "PUT", body: Object.fromEntries(new FormData(form)) });
        $("#providerReviewStatus").innerHTML = statusBadge(result.profile.status);
        $("#providerApprovalNote").hidden = result.profile.status === "approved";
        showToast(words("Profil enregistré. Il sera vérifié par notre équipe.", "تم حفظ الملف. ستراجعه الإدارة."));
      } catch (error) { showToast(error.message, true); }
    } else if (event.target.id === "providerServiceForm") {
      event.preventDefault();
      const form = event.target;
      const formData = Object.fromEntries(new FormData(form));
      formData.priceDzd = Number(formData.priceDzd);
      try {
        const result = await api("/api/provider/services", { method: "POST", body: formData });
        showToast(result.message);
        form.reset();
        await initProvider();
      } catch (error) { showToast(error.message, true); }
    } else if (event.target.id === "availabilityForm") {
      event.preventDefault();
      const availability = weekdays.map((day, weekday) => ({
        weekday,
        startTime: $('[data-start="' + weekday + '"]').value,
        endTime: $('[data-end="' + weekday + '"]').value,
        isAvailable: $('[data-day="' + weekday + '"]').checked
      }));
      try {
        await api("/api/provider/availability", { method: "PUT", body: { availability } });
        showToast(words("Disponibilités enregistrées.", "تم حفظ أوقات التوفر."));
      } catch (error) { showToast(error.message, true); }
    }
  }

  async function handleProviderClick(event) {
    const statusButton = event.target.closest("[data-booking-status]");
    if (statusButton) {
      statusButton.disabled = true;
      try {
        await api("/api/provider/bookings/" + encodeURIComponent(statusButton.dataset.id), {
          method: "PATCH",
          body: { status: statusButton.dataset.bookingStatus }
        });
        await initProvider();
        showToast(words("Demande mise à jour.", "تم تحديث الطلب."));
      } catch (error) { showToast(error.message, true); statusButton.disabled = false; }
    }
  }

  async function handleAdminClick(event) {
    const jump = event.target.closest("[data-jump-admin]");
    const provider = event.target.closest("[data-provider-review]");
    const service = event.target.closest("[data-service-review]");
    const user = event.target.closest("[data-user-status]");
    if (jump) {
      event.preventDefault();
      await loadAdminTab(jump.dataset.jumpAdmin);
    } else if (provider || service || user) {
      const button = provider || service || user;
      button.disabled = true;
      try {
        const endpoint = provider ? "/api/admin/providers/" + encodeURIComponent(button.dataset.id)
          : service ? "/api/admin/services/" + encodeURIComponent(button.dataset.id)
            : "/api/admin/users/" + encodeURIComponent(button.dataset.id);
        const status = provider ? button.dataset.providerReview : service ? button.dataset.serviceReview : button.dataset.userStatus;
        await api(endpoint, { method: "PATCH", body: { status } });
        await loadAdminTab(provider ? "providers" : service ? "services" : "users");
        showToast(words("Modification enregistrée.", "تم حفظ التغيير."));
      } catch (error) { showToast(error.message, true); button.disabled = false; }
    }
  }

  async function handleAdminSubmit(event) {
    const commissionForm = event.target.closest(".commission-form");
    const disputeForm = event.target.closest(".resolve-form");
    const categoryForm = event.target.closest("#categoryCreateForm");
    const categoryDetailsForm = event.target.closest(".category-details-form");
    if (categoryForm) {
      event.preventDefault();
      const body = Object.fromEntries(new FormData(categoryForm));
      body.commissionPercent = Number(body.commissionPercent);
      try {
        await api("/api/admin/categories", { method: "POST", body });
        await loadAdminTab("commissions");
        showToast(words("Catégorie créée.", "تم إنشاء الفئة."));
      } catch (error) { showToast(error.message, true); }
    } else if (categoryDetailsForm) {
      event.preventDefault();
      const body = Object.fromEntries(new FormData(categoryDetailsForm));
      body.active = body.active === "true";
      try {
        await api("/api/admin/categories/" + encodeURIComponent(categoryDetailsForm.dataset.category), { method: "PATCH", body });
        await loadAdminTab("commissions");
        showToast(words("Catégorie mise à jour.", "تم تحديث الفئة."));
      } catch (error) { showToast(error.message, true); }
    } else if (commissionForm) {
      event.preventDefault();
      try {
        await api("/api/admin/categories/" + encodeURIComponent(commissionForm.dataset.category) + "/commission", {
          method: "PATCH",
          body: { commissionPercent: Number(commissionForm.elements.commissionPercent.value) }
        });
        showToast(words("Taux de commission mis à jour.", "تم تحديث نسبة العمولة."));
      } catch (error) { showToast(error.message, true); }
    } else if (disputeForm) {
      event.preventDefault();
      try {
        await api("/api/admin/disputes/" + encodeURIComponent(disputeForm.dataset.disputeId), {
          method: "PATCH",
          body: { resolution: disputeForm.elements.resolution.value }
        });
        await loadAdminTab("disputes");
        showToast(words("Réclamation clôturée.", "تم إغلاق الشكوى."));
      } catch (error) { showToast(error.message, true); }
    }
  }

  async function initialize() {
    document.documentElement.lang = state.language;
    document.documentElement.dir = state.language === "ar" ? "rtl" : "ltr";
    $$("[data-language-toggle]").forEach((button) => button.addEventListener("click", () => setLanguage(state.language === "fr" ? "ar" : "fr")));
    $$("[data-logout]").forEach((button) => button.addEventListener("click", logout));
    $("#notificationsList")?.addEventListener("click", (event) => {
      if (event.target.closest("[data-mark-read]")) event.stopPropagation();
    });
    $("#pushButton")?.addEventListener("click", () => setupPush().catch((error) => showToast(error.message, true)));

    const page = document.body.dataset.page;
    if (page === "auth") {
      setLanguage(state.language);
      await initAuthPage();
      return;
    }
    const role = ({ client: "client", provider: "provider", admin: "admin" })[page];
    if (!role || !(await requireRole(role))) return;
    setLanguage(state.language);
    if (page === "client") {
      $("#clientBookings")?.addEventListener("click", handleClientClick);
      $("#clientBookings")?.addEventListener("submit", handleClientSubmit);
      $("#clientFavorites")?.addEventListener("click", handleClientClick);
      await initClient();
    } else if (page === "provider") {
      $("#providerWorkspace")?.addEventListener("submit", handleProviderSubmit);
      $("#providerWorkspace")?.addEventListener("click", handleProviderClick);
      await initProvider();
    } else if (page === "admin") {
      $("#adminWorkspace")?.addEventListener("click", handleAdminClick);
      $("#adminWorkspace")?.addEventListener("submit", handleAdminSubmit);
      $$("[data-admin-tab]").forEach((button) => button.addEventListener("click", () => loadAdminTab(button.dataset.adminTab).catch((error) => showToast(error.message, true))));
      await initAdmin();
    }
    $$("[data-admin-tab]").forEach((button) => button.addEventListener("click", () => button.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" })));
    if ($("#notificationsList")) {
      $("#notificationsList").addEventListener("click", async (event) => {
        const button = event.target.closest("[data-mark-read]");
        if (!button) return;
        try {
          await api("/api/notifications/" + encodeURIComponent(button.dataset.markRead) + "/read", { method: "POST", body: {} });
          await loadNotifications();
        } catch (error) { showToast(error.message, true); }
      });
    }
  }

  initialize().catch((error) => {
    console.error("TAYEBLI page initialization failed", error.message);
    showToast(error.message, true);
  });
}());
