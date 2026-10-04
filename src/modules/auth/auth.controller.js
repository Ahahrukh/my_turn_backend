import { handle } from '../../common/http.js';
import * as service from './auth.service.js';
import * as otp from './otp.service.js';
export const requestOtp = handle(req => otp.requestOtp(req.input.body, req.app.locals.sms));
export const verifyOtp = handle(req => otp.verifyOtp(req.input.body));
export const register = handle(req => service.register(req.input.body), 201);
export const login = handle(req => service.login(req.input.body));
export const refresh = handle(req => service.refresh(req.input.body));
export const logout = handle(req => service.logout(req.user));
