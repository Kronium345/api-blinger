/**
 * FICTIONAL TEST FIXTURES. These people do not exist. Never load into shared or production databases.
 * Emails use the reserved `.test` TLD; tokens use the `mock:` scheme accepted only by mock providers.
 */
export const fictionalMembers = {
  ada: {
    subject: 'fictional-ada',
    idToken: 'mock:google:fictional-ada',
    billingId: '00000000-0000-4000-8000-00000000a0a0',
  },
  rory: {
    subject: 'fictional-rory',
    idToken: 'mock:apple:fictional-rory',
    billingId: '00000000-0000-4000-8000-00000000b0b0',
  },
} as const;
