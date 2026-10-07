import { handle } from '../../common/http.js';
import * as service from './ai.service.js';
export const questionnaire = handle((req) => service.questionnaire(req.user, req.input.body, req.app.locals.ai), 201);
export const search = handle((req) => service.interpretSearch(req.input.body, req.app.locals.ai));
