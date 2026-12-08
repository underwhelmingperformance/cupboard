import { configureConnectionAttempts } from '@cupboard/shared/connection-attempts';
import { installBase64Polyfill } from '@cupboard/shared/node-base64-polyfill';

import { uploadDiagnostics } from './upload.ts';

installBase64Polyfill();
configureConnectionAttempts();

void uploadDiagnostics();
