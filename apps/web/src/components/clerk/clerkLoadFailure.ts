import { useConnectAuth } from "../../cloud/connectAuth";

export function useClerkLoadFailed() {
  return useConnectAuth().loadFailed === true;
}

export function retryClerkLoad() {
  // Clerk never retries a failed script load. managedAuth starts it over when the
  // network returns; for any other failure a reload is the only recovery.
  window.location.reload();
}
