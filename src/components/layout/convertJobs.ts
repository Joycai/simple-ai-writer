import { useSyncExternalStore } from "react";
import { getConvertJobs, subscribe } from "../../stores/convertJobs";

export { clearConvertFailure, convertBlocker } from "../../stores/convertJobs";

export function useConvertJobs() {
  return useSyncExternalStore(subscribe, getConvertJobs);
}
