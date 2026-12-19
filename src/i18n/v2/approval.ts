/**
 * Bilingual strings for the manager approval modal (discounts/refunds
 * that need an owner/manager PIN). Uses `tr(approval, lang)`.
 */

const ar = {
  title: 'موافقة المدير',
  description: 'يتطلب هذا الإجراء موافقة مدير. أدخل اسم المستخدم ورمز الموافقة.',
  usernameLabel: 'اسم المستخدم (المدير)',
  usernamePlaceholder: 'اسم مستخدم المدير',
  pinLabel: 'رمز الموافقة (PIN)',
  pinPlaceholder: '4–8 أرقام',
  cancel: 'إلغاء',
  confirm: 'تأكيد الموافقة',
  hint: 'اطلب من المدير إدخال رمزه الخاص',
  errors: {
    usernameRequired: 'أدخل اسم المستخدم',
    pinRequired: 'أدخل رمز الموافقة',
    pinInvalid: 'رمز الموافقة يجب أن يكون من 4 إلى 8 أرقام',
  },
}

const en: typeof ar = {
  title: 'Manager approval',
  description: 'This action requires manager approval. Enter the username and approval PIN.',
  usernameLabel: 'Manager username',
  usernamePlaceholder: 'Manager username',
  pinLabel: 'Approval PIN',
  pinPlaceholder: '4–8 digits',
  cancel: 'Cancel',
  confirm: 'Approve',
  hint: 'Ask the manager to enter their private PIN',
  errors: {
    usernameRequired: 'Enter the username',
    pinRequired: 'Enter the approval PIN',
    pinInvalid: 'PIN must be 4–8 digits',
  },
}

export default { ar, en }
