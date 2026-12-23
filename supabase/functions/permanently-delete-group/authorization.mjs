export const SUPER_ADMIN_ID = '1256920b-010c-4792-b75e-25662ae95355';
export const SUPER_ADMIN_EMAIL = 'apinboy@gmail.com';

export function isCurrentSuperAdmin(authUser, profile, helperResult) {
  return helperResult === true &&
    authUser?.id === SUPER_ADMIN_ID &&
    authUser?.email?.toLowerCase() === SUPER_ADMIN_EMAIL &&
    profile?.user_id === SUPER_ADMIN_ID &&
    profile?.status === 'approved' &&
    profile?.is_super_admin === true;
}
