"use client";

export type ConnectivityStatus = "online" | "offline";

export function getConnectivity(): ConnectivityStatus {
  return typeof navigator === "undefined" || navigator.onLine ? "online" : "offline";
}

export function subscribeConnectivity(listener: (status: ConnectivityStatus) => void) {
  if (typeof window === "undefined") return () => undefined;
  const online = () => listener("online");
  const offline = () => listener("offline");
  window.addEventListener("online", online);
  window.addEventListener("offline", offline);
  return () => { window.removeEventListener("online", online); window.removeEventListener("offline", offline); };
}
