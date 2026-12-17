export interface RuntimeImageReadiness {
  state: 'ready' | 'warning' | 'missing' | 'unavailable'
  reference?: string
  target_platform?: string
  image_id?: string
  warnings?: string[]
  message?: string
}
