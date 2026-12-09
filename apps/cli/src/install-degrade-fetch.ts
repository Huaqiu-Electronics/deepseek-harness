/** Install the process-wide degradation retry. Import for its side effect only. */
import { withDegradeRetry } from './degrade-fetch.ts'

globalThis.fetch = withDegradeRetry(globalThis.fetch)
