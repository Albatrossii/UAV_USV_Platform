// Only the special production build is a static, backend-free viewer.
export const localEdition = import.meta.env.PROD && import.meta.env.MODE === 'portable'
export const offlineMessage = '本地版未连接平台'
