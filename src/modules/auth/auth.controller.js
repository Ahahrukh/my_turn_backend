import { handle } from '../../common/http.js';
import * as service from './auth.service.js';
export const register = handle(req => service.register(req.input.body), 201);
export const login = handle(req => service.login(req.input.body));
export const refresh = handle(req => service.refresh(req.input.body));
export const logout = handle(req => service.logout(req.user));
