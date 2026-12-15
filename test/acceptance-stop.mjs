// Safety refusals stop the entire unattended suite; ordinary effect failures remain failures.
export const safetyStop = message => /user activity|physical activity|unexpected (?:foreground|focus)|lost foreground|UserStopped|FOREGROUND_REFUSED|Windows refused|launcher admission refused|input was active|NativeFeatureUnavailable|\bcancelled\b/i.test(String(message));
