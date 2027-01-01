export function canRunHostCommands(ctx: { userRole?: string; canRunCommands?: boolean }): boolean {
  return ctx.userRole === 'superadmin' || ctx.canRunCommands === true;
}
