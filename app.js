import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  serverTimestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { firebaseConfig } from "./firebase-config.js";

const STORAGE_KEY = "printpanda.ledger.v2";
const MIGRATION_KEY = "printpanda.firebase-migration.v1";
const BACKUP_KEY = "printpanda.ledger.v2.backup";
const COST_SETTINGS_KEY = "printpanda.cost-settings.v1";
const ORDERS_COLLECTION = "order";
const TRACKING_COLLECTION = "publicOrderTracking";
const ORDER_STATUSES = [
  "Order Received",
  "Working on Process",
  "Finished",
  "Delivered"
];
const PAYMENT_STATUSES = [
  "Amount Received",
  "Amount Not Received",
  "Partially Received"
];
const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp);
const firebaseAuth = getAuth(firebaseApp);
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHTML = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);
const firebaseErrorCode = (error) =>
  error && typeof error.code === "string" ? ` (${error.code})` : "";

let orders = [];
let costSettings = { filamentCostPerGram: 0, machineCostPerHour: 0 };
let toastTimer;
const selectedOrderIds = new Set();
let legacyMigrationCompleted = false;
let editingOrderId = null;
let selectingOrderToEdit = false;
let trackingOrderId = null;
const updatingOrderFields = new Set();
let loginAttemptInProgress = false;
let currentAdminUid = null;
let authNoticeMessage = "";
let customerOrderSearchInProgress = false;
let customerOrderSearchGeneration = 0;

function readLegacyOrders() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return { raw: null, orders: [] };
    const parsed = JSON.parse(saved);
    const validOrders = Array.isArray(parsed) ? parsed.filter((order) =>
      order && typeof order.id === "string" && typeof order.date === "string" &&
      typeof order.customer === "string" && typeof order.model === "string" &&
      Number.isFinite(Number(order.weight)) && Number.isFinite(Number(order.sellingPrice)) &&
      Number.isFinite(Number(order.productionCost))
    ) : [];
    return { raw: saved, orders: validOrders };
  } catch (error) {
    console.error("Could not read the previous local ledger:", error);
    return { raw: null, orders: [] };
  }
}

function toFirestoreOrder(order) {
  return {
    id: order.id,
    date: order.date,
    customer: order.customer,
    model: order.model,
    weight: Number(order.weight),
    printHours: Number(order.printHours) || 0,
    sellingPrice: Number(order.sellingPrice),
    productionCost: Number(order.productionCost),
    createdAt: Number(order.createdAt) || Date.now(),
    order_date: order.date,
    customer_name: order.customer,
    model_name: order.model,
    quantity: Number(order.quantity) || 1,
    requirements: String(order.requirements || ""),
    customerEmail: String(order.customerEmail || "").trim().toLowerCase(),
    status: ORDER_STATUSES.includes(order.status) ? order.status : ORDER_STATUSES[0],
    paymentStatus: PAYMENT_STATUSES.includes(order.paymentStatus)
      ? order.paymentStatus
      : PAYMENT_STATUSES[1],
    created_at: serverTimestamp()
  };
}

function toPublicOrderTracking(order) {
  return {
    orderId: order.id,
    date: order.date,
    model: order.model,
    quantity: Number(order.quantity) || 1,
    status: ORDER_STATUSES.includes(order.status) ? order.status : ORDER_STATUSES[0]
  };
}

function generateTrackingId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const randomPart = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `PP-${randomPart.toUpperCase()}`;
}

function timestampToMillis(value) {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  if (Number.isFinite(Number(value)) && Number(value) > 0) return Number(value);
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function orderFromSnapshot(snapshot) {
  const data = snapshot.data();
  const dateValue = data.date || data.order_date || "";
  const orderDate = dateValue && typeof dateValue.toDate === "function"
    ? dateValue.toDate().toISOString().slice(0, 10)
    : String(dateValue);
  const createdAt = timestampToMillis(data.createdAt || data.created_at);
  return {
    id: String(data.id || snapshot.id),
    firestoreId: snapshot.id,
    date: orderDate,
    customer: String(data.customer || data.customer_name || ""),
    model: String(data.model || data.model_name || ""),
    weight: Number(data.weight),
    printHours: Number(data.printHours ?? data.print_hours ?? 0),
    sellingPrice: Number(data.sellingPrice ?? data.selling_price ?? 0),
    productionCost: Number(data.productionCost ?? data.production_cost ?? 0),
    quantity: Number(data.quantity) || 1,
    requirements: String(data.requirements || ""),
    customerEmail: String(data.customerEmail || "").trim().toLowerCase(),
    status: ORDER_STATUSES.includes(data.status) ? data.status : ORDER_STATUSES[0],
    paymentStatus: PAYMENT_STATUSES.includes(data.paymentStatus)
      ? data.paymentStatus
      : PAYMENT_STATUSES[1],
    createdAt
  };
}

async function migrateLocalOrders(existingSnapshot) {
  if (legacyMigrationCompleted) return false;
  try {
    if (localStorage.getItem(MIGRATION_KEY) === "completed") {
      legacyMigrationCompleted = true;
      return false;
    }
  } catch (error) {
    console.error("Could not check the local migration status:", error);
  }

  const { raw, orders: legacyOrders } = readLegacyOrders();
  if (!raw) {
    legacyMigrationCompleted = true;
    return false;
  }
  const existingIds = new Set();
  existingSnapshot.forEach((snapshot) => {
    existingIds.add(snapshot.id);
    const data = snapshot.data();
    if (typeof data.id === "string") existingIds.add(data.id);
  });
  const missingOrders = legacyOrders.filter((order) => !existingIds.has(order.id));

  for (let offset = 0; offset < missingOrders.length; offset += 500) {
    const batch = writeBatch(db);
    missingOrders.slice(offset, offset + 500).forEach((order) => {
      batch.set(doc(db, ORDERS_COLLECTION, order.id), toFirestoreOrder(order));
    });
    await batch.commit();
  }

  try {
    localStorage.setItem(BACKUP_KEY, raw);
    localStorage.setItem(MIGRATION_KEY, "completed");
    localStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    console.error("Could not finalize the local order migration:", error);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch (removeError) {
      console.error("Could not remove the migrated local ledger:", removeError);
    }
  }
  legacyMigrationCompleted = true;
  return missingOrders.length > 0;
}

async function loadOrdersFromFirestore() {
  let snapshot = await getDocs(collection(db, ORDERS_COLLECTION));
  const migrated = await migrateLocalOrders(snapshot);
  if (migrated) snapshot = await getDocs(collection(db, ORDERS_COLLECTION));
  const loadedOrders = snapshot.docs.map(orderFromSnapshot).filter((order) =>
    order.id && order.date && order.customer && order.model &&
    Number.isFinite(order.weight) && Number.isFinite(order.printHours) && Number.isFinite(order.sellingPrice) &&
    Number.isFinite(order.productionCost)
  );
  return loadedOrders;
}

async function saveOrder(order, isNewOrder) {
  try {
    const trackingRef = doc(db, TRACKING_COLLECTION, order.id);
    const trackingSnapshot = isNewOrder ? null : await getDoc(trackingRef);
    const batch = writeBatch(db);
    batch.set(
      doc(db, ORDERS_COLLECTION, order.firestoreId || order.id),
      toFirestoreOrder(order)
    );
    if (isNewOrder || trackingSnapshot?.exists()) {
      batch.set(trackingRef, toPublicOrderTracking(order));
    }
    await batch.commit();
  } catch (error) {
    console.error("Could not save order to Firestore:", error);
    throw error;
  }
}

function formatCurrency(value) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency", currency: "INR", minimumFractionDigits: 0, maximumFractionDigits: 2
  }).format(Number(value) || 0);
}

function formatWeight(value) {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(Number(value) || 0);
}

function formatPrintTime(value) {
  return `${new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(Number(value) || 0)} h`;
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime()) ? "—" :
    new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "numeric", year: "numeric" }).format(date);
}

function profitFor(order) {
  return Number(order.sellingPrice) - Number(order.productionCost);
}

function totalsFor(list) {
  return list.reduce((totals, order) => ({
    weight: totals.weight + Number(order.weight),
    sellingPrice: totals.sellingPrice + Number(order.sellingPrice),
    productionCost: totals.productionCost + Number(order.productionCost),
    profit: totals.profit + profitFor(order)
  }), { weight: 0, sellingPrice: 0, productionCost: 0, profit: 0 });
}

function tableMarkup(list, selectable = false) {
  const totals = totalsFor(list);
  if (!list.length) {
    if (orders.length) {
      return `<div class="empty-state"><h3>No matching orders</h3><p>Try changing your search or status filter.</p></div>`;
    }
    return `<div class="empty-state"><div class="empty-art">✳</div><h3>Your ledger is ready</h3><p>Add your first print order to track its weight, print time, selling price, cost, and profit.</p><button class="button button-primary empty-add-order"><span class="plus">+</span> Add first order</button></div>`;
  }
  return `<table class="orders-table ledger-table">
    <thead><tr>${selectable ? '<th class="select-cell"></th>' : ""}<th>Date</th><th>Name</th><th>Model</th><th>Weight (gram)</th><th>Print time</th><th>Selling price</th><th>Production cost</th><th>Profit</th><th>CURRENT STATUS</th>${selectable ? "<th>CHECK STATUS</th>" : ""}</tr></thead>
    <tbody>${list.map((order) => {
      const isComplete = order.status === "Delivered" && order.paymentStatus === "Amount Received";
      return `<tr data-order-id="${escapeHTML(order.id)}">
      ${selectable ? `<td class="select-cell" data-label="Select"><input class="order-checkbox" type="checkbox" data-order-id="${escapeHTML(order.id)}" aria-label="Select ${escapeHTML(order.customer)}" ${selectedOrderIds.has(order.id) ? "checked" : ""} /></td>` : ""}
      <td data-label="Date">${escapeHTML(formatDate(order.date))}</td>
      <td class="ledger-name" data-label="Name">${escapeHTML(order.customer)}</td>
      <td data-label="Model">${escapeHTML(order.model)}</td>
      <td class="numeric-cell" data-label="Weight">${escapeHTML(formatWeight(order.weight))} g</td>
      <td class="numeric-cell" data-label="Print time">${escapeHTML(formatPrintTime(order.printHours))}</td>
      <td class="numeric-cell" data-label="Selling price">${escapeHTML(formatCurrency(order.sellingPrice))}</td>
      <td class="numeric-cell" data-label="Production cost">${escapeHTML(formatCurrency(order.productionCost))}</td>
      <td class="numeric-cell ${profitFor(order) < 0 ? "negative-profit" : "positive-profit"}" data-label="Profit">${escapeHTML(formatCurrency(profitFor(order)))}</td>
      <td data-label="CURRENT STATUS"><span class="completion-indicator ${isComplete ? "is-complete" : "not-complete"}" role="img" aria-label="${isComplete ? "Completed" : "Not completed"}">${isComplete ? "✓" : "—"}</span></td>
      ${selectable ? `<td data-label="CHECK STATUS"><button class="button button-quiet view-status-button" type="button" data-order-id="${escapeHTML(order.id)}">View Status</button></td>` : ""}
    </tr>`;
    }).join("")}</tbody>
    <tfoot><tr>${selectable ? '<th class="select-cell"></th>' : ""}<th colspan="3">TOTAL <span>${list.length} ${list.length === 1 ? "entry" : "entries"}</span></th><td class="numeric-cell">${escapeHTML(formatWeight(totals.weight))}</td><td></td><td class="numeric-cell">${escapeHTML(formatCurrency(totals.sellingPrice))}</td><td class="numeric-cell">${escapeHTML(formatCurrency(totals.productionCost))}</td><td class="numeric-cell ${totals.profit < 0 ? "negative-profit" : "positive-profit"}">${escapeHTML(formatCurrency(totals.profit))}</td><td></td>${selectable ? "<td></td>" : ""}</tr></tfoot>
  </table><div class="mobile-totals">
    <div class="mobile-totals-heading"><strong>Filtered totals</strong><span>${list.length} ${list.length === 1 ? "order" : "orders"}</span></div>
    <div><span>Total weight</span><strong>${escapeHTML(formatWeight(totals.weight))} g</strong></div>
    <div><span>Selling total</span><strong>${escapeHTML(formatCurrency(totals.sellingPrice))}</strong></div>
    <div><span>Production cost</span><strong>${escapeHTML(formatCurrency(totals.productionCost))}</strong></div>
    <div><span>Total profit</span><strong class="${totals.profit < 0 ? "negative-profit" : "positive-profit"}">${escapeHTML(formatCurrency(totals.profit))}</strong></div>
  </div>`;
}

function render() {
  $("#order-nav-count").textContent = orders.length;
  const sorted = [...orders].sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
  $("#recent-orders").innerHTML = tableMarkup(sorted);
  renderOrderList();
}

function renderOrderList() {
  const filtered = getFilteredOrders();
  $("#all-orders").innerHTML = tableMarkup(filtered, true);
  $("#orders-summary").textContent = `${filtered.length} ${filtered.length === 1 ? "entry" : "entries"}${filtered.length !== orders.length ? ` shown · ${orders.length} total` : " saved"}`;
  updateSelectionControls(filtered);
}

function getFilteredOrders() {
  const query = $("#order-search").value.trim().toLowerCase();
  const filter = $("#order-status-filter").value;
  return [...orders].filter((order) =>
    (filter === "all" ||
      (filter.startsWith("order:") && order.status === filter.slice("order:".length)) ||
      (filter.startsWith("payment:") && order.paymentStatus === filter.slice("payment:".length))) &&
    [order.date, formatDate(order.date), order.customer, order.model, order.status, order.paymentStatus]
      .some((value) => String(value || "").toLowerCase().includes(query))
  ).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
}

function openTrackingDialog(order) {
  trackingOrderId = order.id;
  renderTrackingDialog(order);
  const dialog = $("#tracking-dialog");
  if (!dialog.open) dialog.showModal();
}

function viewOrderStatus(event) {
  if (!(event.target instanceof Element)) return;
  const statusButton = event.target.closest(".view-status-button");
  if (!statusButton) return;
  const order = orders.find((item) => item.id === statusButton.dataset.orderId);
  if (!order) {
    showToast("Could not find this order. Refresh the page and try again.");
    return;
  }
  openTrackingDialog(order);
}

function renderTrackingDialog(order) {
  $("#tracking-order-name").textContent = `${order.customer} · ${order.model}`;
  $("#tracking-current-status").textContent = order.status;
  $("#payment-status").value = order.paymentStatus;
  $("#payment-status").disabled = updatingOrderFields.has(`${order.id}:paymentStatus`);
  $("#tracking-timeline").innerHTML = ORDER_STATUSES.map((status, index) => {
    const currentIndex = ORDER_STATUSES.indexOf(order.status);
    const state = index < currentIndex ? "completed" : index === currentIndex ? "current" : "upcoming";
    const disabled = updatingOrderFields.has(`${order.id}:status`);
    return `<li class="timeline-step ${state}">
      <button class="timeline-stage" type="button" data-status="${escapeHTML(status)}" ${index === currentIndex || disabled ? "disabled" : ""} ${index === currentIndex ? 'aria-current="step"' : ""}>
        <span class="timeline-marker" aria-hidden="true">${index < currentIndex ? "✓" : index + 1}</span>
        <span class="timeline-stage-label">${escapeHTML(status)}</span>
        ${index === currentIndex ? '<span class="timeline-current-label">Current</span>' : ""}
      </button>
    </li>`;
  }).join("");
}

async function updateOrderField(orderId, field, value) {
  const order = orders.find((item) => item.id === orderId);
  if (!order || order[field] === value) return;

  const updateKey = `${orderId}:${field}`;
  if (updatingOrderFields.has(updateKey)) return;
  if (field === "status" && value === "Delivered" &&
      !window.confirm(`Mark ${order.customer}'s order as Delivered?`)) return;

  const previousValue = order[field];
  updatingOrderFields.add(updateKey);
  orders = orders.map((item) => item.id === orderId ? { ...item, [field]: value } : item);
  render();
  if (trackingOrderId === orderId) {
    renderTrackingDialog(orders.find((item) => item.id === orderId));
  }

  try {
    const trackingRef = doc(db, TRACKING_COLLECTION, order.id);
    const trackingSnapshot = field === "status" ? await getDoc(trackingRef) : null;
    const batch = writeBatch(db);
    batch.update(
      doc(db, ORDERS_COLLECTION, order.firestoreId || order.id),
      { [field]: value }
    );
    if (trackingSnapshot?.exists()) {
      batch.update(trackingRef, { status: value });
    }
    await batch.commit();
    showToast(field === "status" ? `Order status updated to ${value}.` : `Payment status updated to ${value}.`);
  } catch (error) {
    console.error(`Could not update order ${field} in Firestore:`, error);
    orders = orders.map((item) => item.id === orderId ? { ...item, [field]: previousValue } : item);
    showToast(`Could not save the ${field === "status" ? "order" : "payment"} status${firebaseErrorCode(error)}. Check your connection and Firestore rules.`);
  } finally {
    updatingOrderFields.delete(updateKey);
    render();
    const updatedOrder = orders.find((item) => item.id === orderId);
    if (trackingOrderId === orderId && updatedOrder) renderTrackingDialog(updatedOrder);
  }
}

function updateSelectionControls(visibleOrders) {
  $("#selection-count").textContent = `${selectedOrderIds.size} selected`;
  $("#delete-selected").disabled = selectedOrderIds.size === 0;
  const selectAll = $("#select-all-orders");
  if (!selectAll) return;
  const selectedVisibleCount = visibleOrders.filter((order) => selectedOrderIds.has(order.id)).length;
  selectAll.checked = visibleOrders.length > 0 && selectedVisibleCount === visibleOrders.length;
  selectAll.indeterminate = selectedVisibleCount > 0 && selectedVisibleCount < visibleOrders.length;
  selectAll.disabled = visibleOrders.length === 0;
}

function setSelectionMode(enabled) {
  $("#orders-view").classList.toggle("selection-mode", enabled);
  $("#selection-hint").classList.toggle("hidden", enabled);
  if (enabled) {
    updateSelectionControls(getFilteredOrders());
    return;
  }
  selectedOrderIds.clear();
  renderOrderList();
}

function setOrderEditSelection(enabled) {
  selectingOrderToEdit = enabled;
  $("#orders-view").classList.toggle("selecting-order-for-edit", enabled);
  const button = $("#edit-orders-button");
  const label = enabled ? "Cancel selecting an order to edit" : "Select an order to edit";
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  button.setAttribute("aria-pressed", String(enabled));
  $("#order-edit-hint").textContent = enabled ? "Select an order row to edit, or click the pencil to cancel." : "";
}

function openOrderForEditing(order) {
  setOrderEditSelection(false);
  openDialog(order);
}

function updateOrderSelection(event) {
  const checkbox = event.target;
  if (!(checkbox instanceof HTMLInputElement)) return;
  if (checkbox.id === "select-all-orders") {
    getFilteredOrders().forEach((order) => {
      if (checkbox.checked) selectedOrderIds.add(order.id);
      else selectedOrderIds.delete(order.id);
    });
  } else if (checkbox.dataset.orderId) {
    if (checkbox.checked) selectedOrderIds.add(checkbox.dataset.orderId);
    else selectedOrderIds.delete(checkbox.dataset.orderId);
  } else {
    return;
  }
  updateSelectionControls(getFilteredOrders());
}

let selectionPressTimer = null;
let selectionPress = null;

function startSelectionPress(event) {
  if (!(event.target instanceof Element) || event.button !== 0 ||
      selectingOrderToEdit || $("#orders-view").classList.contains("selection-mode")) return;
  const row = event.target.closest("#all-orders tr[data-order-id]");
  if (!row || event.target.closest("button, input, a")) return;
  clearTimeout(selectionPressTimer);
  selectionPress = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    row
  };
  selectionPressTimer = setTimeout(() => {
    const activePress = selectionPress;
    selectionPress = null;
    selectionPressTimer = null;
    if (!activePress) return;
    const orderId = activePress.row.dataset.orderId;
    const checkbox = activePress.row.querySelector("input.order-checkbox[data-order-id]");
    if (!orderId || !checkbox) return;
    selectedOrderIds.add(orderId);
    checkbox.checked = true;
    setSelectionMode(true);
  }, 550);
}

function moveSelectionPress(event) {
  if (!selectionPress || event.pointerId !== selectionPress.pointerId) return;
  if (Math.hypot(event.clientX - selectionPress.startX, event.clientY - selectionPress.startY) > 10) {
    cancelSelectionPress(event);
  }
}

function cancelSelectionPress(event) {
  if (event && selectionPress && event.pointerId !== selectionPress.pointerId) return;
  clearTimeout(selectionPressTimer);
  selectionPressTimer = null;
  selectionPress = null;
}

async function deleteSelectedOrders() {
  const selected = orders.filter((order) => selectedOrderIds.has(order.id));
  if (!selected.length) return;
  const label = selected.length === 1 ? "order" : "orders";
  if (!window.confirm(`Delete ${selected.length} selected ${label}? This cannot be undone.`)) return;
  try {
    for (let offset = 0; offset < selected.length; offset += 250) {
      const batch = writeBatch(db);
      selected.slice(offset, offset + 250).forEach((order) => {
        batch.delete(doc(db, ORDERS_COLLECTION, order.firestoreId || order.id));
        batch.delete(doc(db, TRACKING_COLLECTION, order.id));
      });
      await batch.commit();
    }
    orders = await loadOrdersFromFirestore();
    setSelectionMode(false);
    render();
    showToast(`${selected.length} ${label} deleted.`);
  } catch (error) {
    console.error("Could not delete selected Firestore orders:", error);
    try {
      orders = await loadOrdersFromFirestore();
      setSelectionMode(false);
      render();
      showToast("Could not delete the selected orders. Check Firestore access.");
    } catch (refreshError) {
      console.error("Could not reload orders after the delete failed:", refreshError);
      showToast("Could not confirm the delete. Refresh the page and check Firestore access.");
    }
  }
}

function setView(name) {
  const ordersView = name === "orders";
  if (!ordersView && selectingOrderToEdit) setOrderEditSelection(false);
  if (!ordersView && $("#orders-view").classList.contains("selection-mode")) {
    setSelectionMode(false);
  }
  const views = {
    dashboard: "#dashboard-view",
    orders: "#orders-view",
    settings: "#settings-view",
    "claude-ai": "#claude-ai-view"
  };
  Object.entries(views).forEach(([view, selector]) => {
    $(selector).classList.toggle("hidden", view !== name);
  });
  $$(".nav-link").forEach((link) => link.classList.toggle("active", link.dataset.view === name));
  const pageTitle = name === "settings" ? "Settings" :
    name === "claude-ai" ? "Claude AI" : ordersView ? "Orders" : "Dashboard";
  $("#breadcrumb-current").textContent = pageTitle;
  document.title = `PrintPanda3D — ${pageTitle}`;
  $("#sidebar").classList.remove("open");
  $("#sidebar-scrim").classList.remove("show");
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2800);
}

function openDialog(order = null) {
  if (selectingOrderToEdit) setOrderEditSelection(false);
  $("#sidebar").classList.remove("open");
  $("#sidebar-scrim").classList.remove("show");
  $("#order-form").reset();
  editingOrderId = order ? order.id : null;
  $('[name="orderId"]', $("#order-form")).value = order
    ? order.id
    : generateTrackingId();
  const productionCostInput = $('[name="productionCost"]', $("#order-form"));
  productionCostInput.readOnly = !order;
  productionCostInput.required = Boolean(order);
  $("#order-dialog-title").textContent = order ? "Edit order" : "New order";
  $("#order-dialog-description").textContent = order
    ? "Update this print order and save your changes."
    : "Enter the print details; production cost is calculated from your settings.";
  $("#save-order-label").textContent = order ? "Save changes" : "Save entry";
  if (order) {
    $('[name="date"]', $("#order-form")).value = order.date;
    $('[name="customer"]', $("#order-form")).value = order.customer;
    $('[name="model"]', $("#order-form")).value = order.model;
    $('[name="weight"]', $("#order-form")).value = order.weight;
    $('[name="printTimeDecimal"]', $("#order-form")).value = order.printHours;
    const printTimeWholeHours = Math.floor(order.printHours);
    $('[name="printHours"]', $("#order-form")).value = printTimeWholeHours;
    $('[name="printMinutes"]', $("#order-form")).value =
      (order.printHours - printTimeWholeHours) * 60;
    $('[name="sellingPrice"]', $("#order-form")).value = order.sellingPrice;
    productionCostInput.value = order.productionCost;
  } else {
    setDefaultDate();
  }
  $("#form-error").textContent = "";
  updateProfitPreview();
  $("#order-dialog").showModal();
  $('[name="customer"]', $("#order-form")).focus();
}

function closeDialog() {
  $("#order-dialog").close();
  editingOrderId = null;
  $('[name="productionCost"]', $("#order-form")).readOnly = true;
}

async function addOrder(event) {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const data = new FormData(form);
  const currentOrder = editingOrderId
    ? orders.find((order) => order.id === editingOrderId)
    : null;
  if (editingOrderId && !currentOrder) {
    $("#form-error").textContent = "Could not find this order. Close the dialog and try again.";
    return;
  }
  const printHoursValue = String(data.get("printHours"));
  const printMinutesValue = String(data.get("printMinutes"));
  const printHours = printTimeHours(Number(printHoursValue) || 0, Number(printMinutesValue) || 0);
  const orderId = String(data.get("orderId") || "").trim();
  const order = {
    ...(currentOrder || {}),
    id: currentOrder ? currentOrder.id : orderId,
    date: String(data.get("date")),
    customer: String(data.get("customer")).trim(),
    model: String(data.get("model")).trim(),
    weight: Number(data.get("weight")),
    printHours,
    sellingPrice: Number(data.get("sellingPrice")),
    productionCost: currentOrder
      ? Number(data.get("productionCost"))
      : productionCostFor(Number(data.get("weight")), printHours),
    status: currentOrder ? currentOrder.status : ORDER_STATUSES[0],
    paymentStatus: currentOrder ? currentOrder.paymentStatus : PAYMENT_STATUSES[1],
    createdAt: currentOrder ? currentOrder.createdAt : Date.now()
  };
  if (!order.id || !order.date ||
      !order.customer || !order.model || !Number.isFinite(order.weight) ||
      !Number.isFinite(order.printHours) || !Number.isFinite(order.sellingPrice) ||
      !Number.isFinite(order.productionCost) ||
      (!printHoursValue && !printMinutesValue) ||
      !Number.isFinite(Number(printHoursValue)) || !Number.isFinite(Number(printMinutesValue)) ||
      order.weight < 0 || order.printHours < 0 || order.sellingPrice < 0 || order.productionCost < 0) {
    $("#form-error").textContent = "Enter a valid order ID, date, name, model, and non-negative weight, time, price, and cost.";
    return;
  }
  try {
    await saveOrder(order, !currentOrder);
  } catch (error) {
    $("#form-error").textContent =
      `Could not save this order to Firebase${firebaseErrorCode(error)}. Check your connection and Firestore rules.`;
    return;
  }
  const savedOrder = { ...order, firestoreId: order.firestoreId || order.id };
  if (currentOrder) {
    orders = orders.map((existing) => existing.id === currentOrder.id ? savedOrder : existing);
  } else {
    orders.push(savedOrder);
  }
  render();
  form.reset();
  setDefaultDate();
  closeDialog();
  updateProfitPreview();
  showToast(currentOrder ? "Order changes saved." : "Ledger entry saved.");
}

function setDefaultDate() {
  const today = new Date();
  const localDate = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  $('[name="date"]', $("#order-form")).value = localDate;
}

function productionCostFor(weight, printHours) {
  const total = weight * costSettings.filamentCostPerGram + printHours * costSettings.machineCostPerHour;
  return Math.round((total + Number.EPSILON) * 100) / 100;
}

function printTimeHours(hours, minutes) {
  return hours + minutes / 60;
}

function syncPrintTimePartsFromDecimal() {
  const decimalInput = $('[name="printTimeDecimal"]', $("#order-form"));
  const hoursInput = $('[name="printHours"]', $("#order-form"));
  const minutesInput = $('[name="printMinutes"]', $("#order-form"));
  if (!decimalInput.value) {
    hoursInput.value = "";
    minutesInput.value = "";
    return;
  }
  const decimalHours = Number(decimalInput.value);
  if (!Number.isFinite(decimalHours) || decimalHours < 0) return;
  const hours = Math.floor(decimalHours);
  const minutes = Number(((decimalHours - hours) * 60).toFixed(8));
  hoursInput.value = String(hours);
  minutesInput.value = String(minutes);
}

function syncPrintTimeDecimalFromParts() {
  const decimalInput = $('[name="printTimeDecimal"]', $("#order-form"));
  const hoursInput = $('[name="printHours"]', $("#order-form"));
  const minutesInput = $('[name="printMinutes"]', $("#order-form"));
  if (!hoursInput.value && !minutesInput.value) {
    decimalInput.value = "";
    return;
  }
  const hours = Number(hoursInput.value) || 0;
  const minutes = Number(minutesInput.value) || 0;
  decimalInput.value = String(Number(printTimeHours(hours, minutes).toFixed(8)));
}

function updateProfitPreview() {
  const cost = updateProductionCostPreview();
  const sellingPrice = Number($('[name="sellingPrice"]', $("#order-form")).value) || 0;
  const profit = sellingPrice - cost;
  $("#profit-preview").textContent = formatCurrency(profit);
  $("#profit-preview").classList.toggle("negative-profit", profit < 0);
  $("#profit-preview").classList.toggle("positive-profit", profit >= 0);
}

function updateProductionCostPreview() {
  const productionCostInput = $('[name="productionCost"]', $("#order-form"));
  if (editingOrderId) {
    $("#production-cost-breakdown").textContent = "Production cost can be adjusted for this order.";
    return Number(productionCostInput.value) || 0;
  }
  const weight = Number($('[name="weight"]', $("#order-form")).value) || 0;
  const hours = Number($('[name="printHours"]', $("#order-form")).value) || 0;
  const minutes = Number($('[name="printMinutes"]', $("#order-form")).value) || 0;
  const printHours = printTimeHours(hours, minutes);
  const filamentCost = weight * costSettings.filamentCostPerGram;
  const machineCost = printHours * costSettings.machineCostPerHour;
  const cost = productionCostFor(weight, printHours);
  productionCostInput.value = cost.toFixed(2);
  $("#production-cost-breakdown").textContent =
    `Filament ${formatCurrency(filamentCost)} + machine ${formatCurrency(machineCost)}`;
  return cost;
}

function loadCostSettings() {
  try {
    const saved = localStorage.getItem(COST_SETTINGS_KEY);
    if (!saved) return;
    const parsed = JSON.parse(saved);
    const filamentCostPerGram = Number(parsed.filamentCostPerGram);
    const machineCostPerHour = Number(parsed.machineCostPerHour);
    if (!Number.isFinite(filamentCostPerGram) || filamentCostPerGram < 0 ||
        !Number.isFinite(machineCostPerHour) || machineCostPerHour < 0) {
      throw new Error("Saved cost settings are invalid.");
    }
    costSettings = { filamentCostPerGram, machineCostPerHour };
  } catch (error) {
    console.error("Could not load cost settings:", error);
    showToast("Could not load saved cost settings. Check browser storage.");
  }
}

function saveCostSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const data = new FormData(form);
  const nextSettings = {
    filamentCostPerGram: Number(data.get("filamentCostPerGram")),
    machineCostPerHour: Number(data.get("machineCostPerHour"))
  };
  if (!Number.isFinite(nextSettings.filamentCostPerGram) || nextSettings.filamentCostPerGram < 0 ||
      !Number.isFinite(nextSettings.machineCostPerHour) || nextSettings.machineCostPerHour < 0) {
    $("#settings-error").textContent = "Enter valid non-negative amounts for both rates.";
    return;
  }
  try {
    localStorage.setItem(COST_SETTINGS_KEY, JSON.stringify(nextSettings));
  } catch (error) {
    console.error("Could not save cost settings:", error);
    $("#settings-error").textContent = "Could not save settings. Check browser storage and try again.";
    return;
  }
  costSettings = nextSettings;
  $("#settings-error").textContent = "";
  updateProfitPreview();
  showToast("Cost settings saved.");
}

function setAuthMode(mode) {
  const isAdmin = mode === "admin";
  $("#admin-login-form").classList.toggle("hidden", !isAdmin);
  $("#auth-title").textContent = isAdmin
    ? "Admin Login"
    : "Welcome back";
  $("#auth-subtitle").textContent = isAdmin
    ? "Sign in with an authorized PrintPanda admin account."
    : "Choose how you want to continue.";
  $("#choose-admin-login").classList.toggle("active", isAdmin);
  $("#choose-customer-login").classList.remove("active");
}

function showAuthScreen(mode = null, notice = "") {
  cancelCustomerOrderSearch();
  if ($("#order-dialog").open) $("#order-dialog").close();
  if ($("#tracking-dialog").open) $("#tracking-dialog").close();
  $("#app-shell").classList.add("hidden");
  $("#customer-view").classList.add("hidden");
  $("#auth-view").classList.remove("hidden");
  $("#customer-order-loading").classList.add("hidden");
  setAuthMode(mode);
  if (notice) authNoticeMessage = notice;
  $("#auth-notice").textContent = authNoticeMessage;
}

function showCustomerTrackingPage() {
  cancelCustomerOrderSearch();
  $("#app-shell").classList.add("hidden");
  $("#auth-view").classList.add("hidden");
  $("#customer-view").classList.remove("hidden");
  $("#customer-order-lookup").reset();
  $("#customer-order-error").textContent = "";
  $("#customer-order-loading").classList.add("hidden");
  $("#customer-order-result").classList.add("hidden");
}

function cancelCustomerOrderSearch() {
  customerOrderSearchGeneration += 1;
  customerOrderSearchInProgress = false;
  $("#customer-order-loading").classList.add("hidden");
  const searchButton = $('#customer-order-lookup button[type="submit"]');
  searchButton.disabled = false;
}

function authErrorMessage(error) {
  const messages = {
    "auth/invalid-credential": "The email or password is incorrect.",
    "auth/user-not-found": "No account was found for that email.",
    "auth/wrong-password": "The email or password is incorrect.",
    "auth/too-many-requests": "Too many attempts. Wait a while and try again.",
    "auth/unauthorized-domain": "This website domain is not enabled for Firebase Authentication."
  };
  return messages[error?.code] || error?.message || "Authentication failed. Please try again.";
}

function customerOrderSearchErrorMessage(error) {
  if (error?.code === "permission-denied") {
    return "Order tracking is not enabled yet. The shop must publish the Firestore rules.";
  }
  if (error?.code === "unavailable" || error?.code === "deadline-exceeded") {
    return "Order search is temporarily unavailable. Please try again.";
  }
  return `Could not search orders${firebaseErrorCode(error)}. Check your connection and try again.`;
}

function showSignedInScreen() {
  $("#auth-view").classList.add("hidden");
  $("#app-shell").classList.remove("hidden");
  $("#customer-view").classList.add("hidden");
}

async function routeAuthenticatedUser(user) {
  const tokenResult = await user.getIdTokenResult(true);
  if (tokenResult.claims.admin === true) {
    showSignedInScreen();
    setView("dashboard");
    $("#today-label").textContent = new Intl.DateTimeFormat("en-IN", {
      weekday: "short", day: "numeric", month: "short", year: "numeric"
    }).format(new Date());
    if (currentAdminUid !== user.uid) {
      currentAdminUid = user.uid;
      await initializeOrders();
    }
    return;
  }

  const customerLookupOpen = !$("#customer-view").classList.contains("hidden");
  await signOut(firebaseAuth);
  currentAdminUid = null;
  if (!customerLookupOpen) {
    showAuthScreen("admin", "This account is not authorized for admin access.");
  }
}

function customerTimelineMarkup(status) {
  const currentIndex = ORDER_STATUSES.indexOf(status);
  return ORDER_STATUSES.map((stage, index) => {
    const state = index < currentIndex ? "completed" : index === currentIndex ? "current" : "upcoming";
    return `<li class="customer-timeline-step ${state}">
      <span class="customer-timeline-marker" aria-hidden="true">${index < currentIndex ? "✓" : index + 1}</span>
      <span>${escapeHTML(stage)}</span>${index === currentIndex ? '<span class="customer-timeline-current">Current</span>' : ""}
    </li>`;
  }).join("");
}

function showCustomerOrder(order) {
  const status = ORDER_STATUSES.includes(order.status) ? order.status : ORDER_STATUSES[0];
  $("#customer-order-title").textContent = String(order.model || "");
  $("#customer-order-id").textContent = String(order.orderId || "");
  $("#customer-order-date").textContent = formatDate(String(order.date || ""));
  $("#customer-order-quantity").textContent = String(Number(order.quantity) || 1);
  $("#customer-order-status").textContent = status;
  $("#customer-order-timeline").innerHTML = customerTimelineMarkup(status);
  $("#customer-order-result").classList.remove("hidden");
}

async function findCustomerOrder(event) {
  event.preventDefault();
  if (customerOrderSearchInProgress) return;
  const searchGeneration = ++customerOrderSearchGeneration;
  const orderId = String(new FormData(event.currentTarget).get("orderId") || "").trim();
  const errorElement = $("#customer-order-error");
  const searchButton = event.currentTarget.querySelector('button[type="submit"]');
  errorElement.textContent = "";
  $("#customer-order-result").classList.add("hidden");
  if (!orderId) {
    errorElement.textContent = "Enter an Order ID to search.";
    return;
  }
  if (orderId.includes("/") || orderId.length > 120) {
    errorElement.textContent = "Enter a valid Order ID.";
    return;
  }

  customerOrderSearchInProgress = true;
  searchButton.disabled = true;
  $("#customer-order-loading").classList.remove("hidden");
  try {
    const snapshot = await getDoc(doc(db, TRACKING_COLLECTION, orderId));
    if (searchGeneration !== customerOrderSearchGeneration) return;
    if (!snapshot.exists() || snapshot.data().orderId !== orderId) {
      errorElement.textContent = "Order ID Not Found";
      return;
    }
    showCustomerOrder(snapshot.data());
  } catch (error) {
    if (searchGeneration !== customerOrderSearchGeneration) return;
    console.error("Could not look up the order:", error);
    errorElement.textContent = customerOrderSearchErrorMessage(error);
  } finally {
    if (searchGeneration === customerOrderSearchGeneration) {
      customerOrderSearchInProgress = false;
      searchButton.disabled = false;
      $("#customer-order-loading").classList.add("hidden");
    }
  }
}

$("#today-label").textContent = new Intl.DateTimeFormat("en-IN", {
  weekday: "short", day: "numeric", month: "short", year: "numeric"
}).format(new Date());
loadCostSettings();
$('[name="filamentCostPerGram"]', $("#settings-form")).value = costSettings.filamentCostPerGram;
$('[name="machineCostPerHour"]', $("#settings-form")).value = costSettings.machineCostPerHour;
setDefaultDate();
$$(".nav-link").forEach((link) => link.addEventListener("click", () => {
  if (link.dataset.view) setView(link.dataset.view);
}));
$("#sidebar-add-order").addEventListener("click", () => openDialog());
$("#close-dialog").addEventListener("click", closeDialog);
$("#cancel-dialog").addEventListener("click", closeDialog);
$("#order-form").addEventListener("submit", addOrder);
$("#settings-form").addEventListener("submit", saveCostSettings);
$("#order-search").addEventListener("input", renderOrderList);
$("#order-status-filter").addEventListener("change", renderOrderList);
$("#all-orders").addEventListener("change", updateOrderSelection);
$("#all-orders").addEventListener("pointerdown", startSelectionPress);
$("#all-orders").addEventListener("click", viewOrderStatus);
$("#all-orders").addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  if (!selectingOrderToEdit || event.target.closest("button, input, a")) return;
  const row = event.target.closest("tr[data-order-id]");
  if (!row) return;
  const order = orders.find((item) => item.id === row.dataset.orderId);
  if (!order) {
    showToast("Could not find this order. Refresh the page and try again.");
    return;
  }
  openOrderForEditing(order);
});
document.addEventListener("pointermove", moveSelectionPress);
document.addEventListener("pointerup", cancelSelectionPress);
document.addEventListener("pointercancel", cancelSelectionPress);
$("#all-orders").addEventListener("contextmenu", (event) => {
  if (event.target instanceof Element && event.target.closest("tr[data-order-id]")) {
    event.preventDefault();
  }
});
$("#select-all-orders").addEventListener("change", updateOrderSelection);
$("#delete-selected").addEventListener("click", deleteSelectedOrders);
$("#exit-selection-mode").addEventListener("click", () => setSelectionMode(false));
$("#edit-orders-button").addEventListener("click", () => setOrderEditSelection(!selectingOrderToEdit));
$$('[name="sellingPrice"], [name="weight"], [name="productionCost"]', $("#order-form"))
  .forEach((input) => {
    input.addEventListener("input", updateProfitPreview);
    input.addEventListener("change", updateProfitPreview);
  });
const decimalPrintTimeInput = $('[name="printTimeDecimal"]', $("#order-form"));
decimalPrintTimeInput.addEventListener("input", () => {
  syncPrintTimePartsFromDecimal();
  updateProfitPreview();
});
decimalPrintTimeInput.addEventListener("change", () => {
  syncPrintTimePartsFromDecimal();
  updateProfitPreview();
});
$$('[name="printHours"], [name="printMinutes"]', $("#order-form")).forEach((input) => {
  const syncTimeAndPreview = () => {
    syncPrintTimeDecimalFromParts();
    updateProfitPreview();
  };
  input.addEventListener("input", syncTimeAndPreview);
  input.addEventListener("change", syncTimeAndPreview);
});
document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  if (event.target.closest(".empty-add-order")) openDialog();
});
$("#mobile-menu").addEventListener("click", () => {
  $("#sidebar").classList.add("open");
  $("#sidebar-scrim").classList.add("show");
});
$("#sidebar-scrim").addEventListener("click", () => {
  $("#sidebar").classList.remove("open");
  $("#sidebar-scrim").classList.remove("show");
});
$("#order-dialog").addEventListener("click", (event) => {
  if (event.target === $("#order-dialog")) closeDialog();
});
$("#order-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  closeDialog();
});
$("#close-tracking-dialog").addEventListener("click", () => $("#tracking-dialog").close());
$("#tracking-dialog").addEventListener("close", () => {
  trackingOrderId = null;
});
$("#tracking-dialog").addEventListener("click", (event) => {
  if (event.target === $("#tracking-dialog")) $("#tracking-dialog").close();
});
$("#tracking-timeline").addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  const stageButton = event.target.closest("button[data-status]");
  if (stageButton && trackingOrderId) {
    void updateOrderField(trackingOrderId, "status", stageButton.dataset.status);
  }
});
$("#payment-status").addEventListener("change", (event) => {
  if (trackingOrderId) {
    void updateOrderField(trackingOrderId, "paymentStatus", event.currentTarget.value);
  }
});
$("#choose-admin-login").addEventListener("click", () => setAuthMode("admin"));
$("#choose-customer-login").addEventListener("click", showCustomerTrackingPage);

async function authenticate(action) {
  loginAttemptInProgress = true;
  authNoticeMessage = "";
  $("#auth-notice").textContent = "";
  $("#admin-login-error").textContent = "";
  try {
    const credential = await action();
    await routeAuthenticatedUser(credential.user);
  } catch (error) {
    console.error("Authentication failed:", error);
    $("#admin-login-error").textContent = authErrorMessage(error);
  } finally {
    loginAttemptInProgress = false;
  }
}

$("#admin-login-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!event.currentTarget.reportValidity()) return;
  const data = new FormData(event.currentTarget);
  void authenticate(
    () => signInWithEmailAndPassword(firebaseAuth, String(data.get("email")).trim(), String(data.get("password")))
  );
});
$("#customer-order-lookup").addEventListener("submit", findCustomerOrder);
$("#admin-signout").addEventListener("click", async () => {
  try {
    await signOut(firebaseAuth);
  } catch (error) {
    console.error("Could not sign out the admin:", error);
    showToast(`Could not sign out${firebaseErrorCode(error)}. Try again.`);
  }
});
$("#customer-signout").addEventListener("click", () => showAuthScreen());
onAuthStateChanged(firebaseAuth, (user) => {
  if (loginAttemptInProgress) return;
  if (!user) {
    trackingOrderId = null;
    currentAdminUid = null;
    orders = [];
    if ($("#customer-view").classList.contains("hidden")) showAuthScreen();
    return;
  }
  void routeAuthenticatedUser(user).catch((error) => {
    console.error("Could not restore the signed-in session:", error);
    showAuthScreen(null, `Could not restore your session${firebaseErrorCode(error)}. Sign in again.`);
  });
});

async function initializeOrders() {
  try {
    orders = await loadOrdersFromFirestore();
    render();
  } catch (error) {
    console.error("Could not load orders from Firestore:", error);
    render();
    showToast(`Could not load Firebase orders${firebaseErrorCode(error)}. Check Firestore rules.`);
  }
}
