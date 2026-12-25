const {initializeApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {HttpsError, onCall} = require("firebase-functions/v2/https");

initializeApp();

const db = getFirestore();
const ORDER_STATUSES = [
  "Order Received",
  "Working on Process",
  "Finished",
  "Delivered"
];

function formatOrderDate(value) {
  if (value && typeof value.toDate === "function") {
    return value.toDate().toISOString().slice(0, 10);
  }
  return String(value || "");
}

exports.lookupOrder = onCall(async (request) => {
  const orderId = typeof request.data?.orderId === "string"
    ? request.data.orderId.trim()
    : "";
  if (!orderId || orderId.length > 120 || orderId.includes("/")) {
    throw new HttpsError("invalid-argument", "Enter a valid Order ID.");
  }

  let orderSnapshot = await db.collection("order").doc(orderId).get();
  if (!orderSnapshot.exists) {
    const matches = await db.collection("order").where("id", "==", orderId).limit(1).get();
    orderSnapshot = matches.docs[0] || null;
  }
  if (!orderSnapshot) return {found: false};

  const data = orderSnapshot.data();
  const status = ORDER_STATUSES.includes(data.status) ? data.status : ORDER_STATUSES[0];
  return {
    found: true,
    order: {
      orderId: String(data.id || orderSnapshot.id),
      date: formatOrderDate(data.date || data.order_date),
      model: String(data.model || data.model_name || ""),
      quantity: Number(data.quantity) > 0 ? Number(data.quantity) : 1,
      status
    }
  };
});
