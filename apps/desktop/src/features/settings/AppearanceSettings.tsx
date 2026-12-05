import { useState } from 'react'
import { getLanguage, setLanguage, t, useLocale, type Language } from '../../lib/i18n'

export function AppearanceSettings() {
  useLocale()
  const [failure, setFailure] = useState(false)
  return <div className="dialog-body">
    <div className="field">
      <label className="field-label" htmlFor="ui-language">{t('语言')}</label>
      <select id="ui-language" className="field-input" value={getLanguage()} onChange={event => {
        setFailure(!setLanguage(event.target.value as Language))
      }}>
        <option value="system">{t('跟随系统')}</option>
        <option value="zh-CN" lang="zh-CN">简体中文</option>
        <option value="en" lang="en">English</option>
      </select>
    </div>
    {failure ? <p className="warn" role="status">{t('语言仅在当前窗口生效，无法保存偏好。')}</p> : null}
  </div>
}
